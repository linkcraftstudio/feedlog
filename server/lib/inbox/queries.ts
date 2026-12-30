import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Content } from '../../../shared/agent/content'
import { agentError, transaction } from '../agent/runtime'
import { normalizeLanguageCode, normalizeLocale } from '../../../shared/constants/locales'
import { resolveBrandGlossary, resolveMultilingual } from '../../../shared/utils/multilingual'
import { hasSamplePrefix } from '../../../shared/utils/sample-prefix'
import type { listInput, mentionsInput, pageInput } from '../../../shared/inbox/schemas'
import { isTranslationConfigured, resolveStaticSampleTranslation, type TranslationCacheDb } from '../translation'
import { isPlaceholderExternalEmail } from '../integrations/slack-identity'
import { conversationResult, takeoverPendingSql, type InboxRuntime, type ConversationRow } from './service'
import { applyConversationItemFields, extractConversationItemFields, translateConversationItems } from './translation'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseUuidList(raw: string | undefined, max = 20): string[] {
  if (!raw) return []
  const ids = raw
    .split(',')
    .map(s => s.trim())
    .filter(s => UUID_REGEX.test(s))
  return [...new Set(ids)].slice(0, max)
}

async function loadInboxGlossary(runtime: InboxRuntime, orgId: string): Promise<string[]> {
  try {
    const { rows: [orgRow] } = await runtime.pool.query<{ name: string | null; metadata: string | null }>(
      'SELECT name, metadata FROM organization WHERE id=$1 LIMIT 1',
      [orgId],
    )
    const multilingual = resolveMultilingual(orgRow?.metadata)
    return resolveBrandGlossary(orgRow?.name, multilingual.glossary)
  } catch {
    return []
  }
}

function truncatePreview(text: string): string | null {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean
}

function extractPreviewFromParts(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null
  const text = parts
    .filter((p): p is { type: 'text'; text: string } => Boolean(p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string'))
    .map(p => p.text)
    .join(' ')
  return truncatePreview(text)
}

export async function listConversations(
  runtime: InboxRuntime,
  orgId: string,
  input: z.infer<typeof listInput>,
  userId?: string,
  options?: { db?: TranslationCacheDb },
) {
  const requestedIds = parseUuidList(input.ids, 20)
  const effectiveQueue = input.queue ?? 'all'
  const effectiveChannel = input.channel ?? 'all'
  const effectiveSort = input.sort ?? (effectiveQueue === 'unassigned' ? 'waiting_asc' : 'activity_desc')
  const signature = createHash('sha256')
    .update(JSON.stringify([effectiveQueue, input.status, effectiveChannel, input.assignee, input.priority, input.q, effectiveSort]))
    .digest('hex')

  const values: unknown[] = [orgId]
  const bind = (value: unknown) => {
    values.push(value)
    return `$${values.length}`
  }
  const conditions = ['c.org_id=$1', 'c.last_seq>0']

  if (requestedIds.length) {
    conditions.push(`c.id = ANY(${bind(requestedIds)}::uuid[])`)
  } else {
    if (effectiveQueue === 'mine') {
      if (!userId) return { items: [], nextCursor: null }
      conditions.push(`c.assignee_user_id=${bind(userId)}`)
      conditions.push(`c.status IN ('open','pending','snoozed')`)
    } else if (effectiveQueue === 'unassigned') {
      conditions.push('c.assignee_user_id IS NULL')
      conditions.push(`c.status IN ('open','pending')`)
    } else if (input.assignee && input.assignee !== 'anyone') {
      if (input.assignee === 'unassigned') conditions.push('c.assignee_user_id IS NULL')
      else conditions.push(`c.assignee_user_id=${bind(input.assignee)}`)
    }

    if (input.status !== 'all') conditions.push(`c.status=${bind(input.status)}`)
    if (effectiveChannel !== 'all') conditions.push(`coalesce(c.channel,'widget')=${bind(effectiveChannel)}`)
    if (input.priority !== 'all') conditions.push(`c.priority=${bind(input.priority === 'high' ? 1 : 0)}`)
    if (input.q) {
      const pattern = bind(`%${input.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(u.name ILIKE ${pattern} OR (NOT coalesce(u.is_anonymous,false) AND u.email ILIKE ${pattern}) OR (coalesce(u.is_anonymous,false) AND nullif(btrim(c.metadata->'contact'->>'email'),'') ILIKE ${pattern}) OR c.title ILIKE ${pattern} OR EXISTS(SELECT 1 FROM conversation_item i,LATERAL jsonb_array_elements(i.content->'parts') p WHERE i.conversation_id=c.id AND p->>'type'='text' AND p->>'text' ILIKE ${pattern}))`,
      )
    }
  }

  let orderBySql: string
  let cursorSelectSql: string
  const activityExpr = 'coalesce(c.staff_activity_at, c.last_message_at)'
  const waitingExpr =
    "CASE WHEN c.status = 'open' THEN coalesce(c.waiting_since, c.last_message_at) ELSE '9999-12-31T00:00:00Z'::timestamptz END"

  if (effectiveSort === 'waiting_asc') {
    orderBySql = `${waitingExpr} ASC, ${activityExpr} ASC, c.id ASC`
    cursorSelectSql = `to_char(${waitingExpr} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time, to_char(${activityExpr} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_secondary`
    if (input.cursor) {
      let cursor
      try {
        cursor = z
          .tuple([z.string(), z.string(), z.uuid(), z.literal(signature)])
          .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      } catch {
        agentError(422, 'invalid_cursor', 'Cursor does not match this query')
      }
      conditions.push(
        `(${waitingExpr}, ${activityExpr}, c.id) > (${bind(cursor[0])}::timestamptz, ${bind(cursor[1])}::timestamptz, ${bind(cursor[2])}::uuid)`,
      )
    }
  } else if (effectiveSort === 'priority_desc') {
    orderBySql = `c.priority DESC, ${activityExpr} DESC, c.id DESC`
    cursorSelectSql = `to_char(${activityExpr} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time, c.priority::text AS cursor_secondary`
    if (input.cursor) {
      let cursor
      try {
        cursor = z
          .tuple([z.string(), z.string(), z.uuid(), z.literal(signature)])
          .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      } catch {
        agentError(422, 'invalid_cursor', 'Cursor does not match this query')
      }
      conditions.push(
        `(c.priority, ${activityExpr}, c.id) < (${bind(Number(cursor[1]))}::smallint, ${bind(cursor[0])}::timestamptz, ${bind(cursor[2])}::uuid)`,
      )
    }
  } else if (effectiveSort === 'started_desc') {
    orderBySql = 'c.created_at DESC, c.id DESC'
    cursorSelectSql = "to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_time"
    if (input.cursor) {
      let cursor
      try {
        cursor = z
          .tuple([z.iso.datetime(), z.uuid(), z.literal(signature)])
          .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      } catch {
        agentError(422, 'invalid_cursor', 'Cursor does not match this query')
      }
      conditions.push(`(c.created_at, c.id) < (${bind(cursor[0])}::timestamptz, ${bind(cursor[1])}::uuid)`)
    }
  } else {
    const desc = effectiveSort !== 'oldest'
    orderBySql = `${activityExpr} ${desc ? 'DESC' : 'ASC'}, c.id ${desc ? 'DESC' : 'ASC'}`
    cursorSelectSql = `to_char(${activityExpr} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`
    if (input.cursor) {
      let cursor
      try {
        cursor = z
          .tuple([z.iso.datetime(), z.uuid(), z.literal(signature)])
          .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      } catch {
        agentError(422, 'invalid_cursor', 'Cursor does not match this query')
      }
      conditions.push(
        `(${activityExpr}, c.id) ${desc ? '<' : '>'} (${bind(cursor[0])}::timestamptz, ${bind(cursor[1])}::uuid)`,
      )
    }
  }

  const unreadMentionSql = userId
    ? `EXISTS(SELECT 1 FROM inbox_mention im WHERE im.org_id=c.org_id AND im.conversation_id=c.id AND im.mentioned_user_id=${bind(userId)} AND im.read_at IS NULL) AS has_unread_mention`
    : 'false AS has_unread_mention'

  const { rows } = await runtime.pool.query<
    ConversationRow & {
      cursor_time: string
      cursor_secondary?: string
      customer_name: string | null
      customer_image: string | null
      customer_is_anonymous: boolean | null
      customer_user_locale: string | null
    }
  >(
    `SELECT c.*, ${takeoverPendingSql} AS takeover_pending, ${cursorSelectSql}, ${unreadMentionSql},
       u.name AS customer_name, u.image AS customer_image, u.is_anonymous AS customer_is_anonymous, u.locale AS customer_user_locale,
       a.name AS assignee_name, a.image AS assignee_image
     FROM conversation c
     LEFT JOIN "user" u ON u.id = c.user_id
     LEFT JOIN "user" a ON a.id = c.assignee_user_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${orderBySql}
     LIMIT ${bind(input.limit + 1)}`,
    values,
  )

  const items = rows.slice(0, input.limit)
  const last = items.at(-1)
  const nextCursorPayload =
    rows.length > input.limit && last
      ? effectiveSort === 'waiting_asc' || effectiveSort === 'priority_desc'
        ? [last.cursor_time, last.cursor_secondary ?? '', last.id, signature]
        : [last.cursor_time, last.id, signature]
      : null

  let workingLocale: string | null = normalizeLanguageCode(input.locale) ?? normalizeLocale(input.locale)
  if (!workingLocale && userId) {
    try {
      const { rows: [pref] } = await runtime.pool.query<{ locale: string | null }>(
        'SELECT mp.locale FROM member_preference mp JOIN member m ON m.id=mp.member_id WHERE m.organization_id=$1 AND m.user_id=$2 LIMIT 1',
        [orgId, userId],
      )
      workingLocale = normalizeLocale(pref?.locale)
    } catch {
      // Graceful if minimal schema omits member_preference.
    }
  }
  if (!workingLocale) {
    try {
      const { rows: [orgMeta] } = await runtime.pool.query<{ metadata: string | null }>(
        'SELECT metadata FROM organization WHERE id=$1 LIMIT 1',
        [orgId],
      )
      workingLocale = resolveMultilingual(orgMeta?.metadata).defaultLocale
    } catch {
      workingLocale = 'en'
    }
  }

  const latestMap = new Map<string, {
    latestItemId: string
    translatedPreview: string | null
    latestAuthorType: string
    latestSourceLocale: string | null
  }>()
  const customerLocaleMap = new Map<string, string>()
  if (items.length) {
    try {
      const convIds = items.map(r => r.id)
      const { rows: customerLocaleRows } = await runtime.pool.query<{
        conversation_id: string
        source_locale: string | null
      }>(
        `SELECT DISTINCT ON (i.conversation_id)
           i.conversation_id,
           t.source_locale
         FROM conversation_item i
         JOIN content_translation t
           ON t.entity_type = 'conversation_item'
          AND t.entity_id = i.id
          AND t.status = 'ready'
          AND t.source_locale IS NOT NULL
         WHERE i.conversation_id = ANY($1::uuid[])
           AND i.author_type = 'customer'
         ORDER BY i.conversation_id, i.seq DESC, t.updated_at DESC`,
        [convIds],
      )
      for (const r of customerLocaleRows) {
        const norm = normalizeLanguageCode(r.source_locale)
        if (norm) customerLocaleMap.set(r.conversation_id, norm)
      }

      if (workingLocale) {
        const sampleConvIds = new Set(items.filter(r => hasSamplePrefix(r.title)).map(r => r.id))
        const { rows: latestRows } = await runtime.pool.query<{
          conversation_id: string
          item_id: string
          author_type: string
          content: Content | null
          source_locale: string | null
          translated_parts: unknown
        }>(
          `SELECT DISTINCT ON (i.conversation_id)
             i.conversation_id,
             i.id AS item_id,
             i.author_type,
             i.content,
             t.source_locale,
             t.payload->'parts' AS translated_parts
           FROM conversation_item i
           LEFT JOIN content_translation t
             ON t.entity_type = 'conversation_item'
            AND t.entity_id = i.id
            AND t.locale = $2
            AND t.status = 'ready'
           WHERE i.conversation_id = ANY($1::uuid[])
             AND i.author_type IN ('customer', 'staff', 'agent')
           ORDER BY i.conversation_id, i.seq DESC`,
          [convIds, workingLocale],
        )
        for (const r of latestRows) {
          let translatedPreview = extractPreviewFromParts(r.translated_parts)
          let latestSourceLocale = r.source_locale
          if (!translatedPreview && sampleConvIds.has(r.conversation_id) && r.content?.parts) {
            const fields = extractConversationItemFields(r.content.parts)
            const staticHit = resolveStaticSampleTranslation('conversation_item', fields, workingLocale)
            if (staticHit) {
              const parts = applyConversationItemFields(r.content.parts, staticHit.fields)
              translatedPreview = extractPreviewFromParts(parts)
              latestSourceLocale = latestSourceLocale ?? staticHit.sourceLocale
              if (!customerLocaleMap.has(r.conversation_id)) {
                customerLocaleMap.set(r.conversation_id, staticHit.sourceLocale)
              }
            }
          }
          latestMap.set(r.conversation_id, {
            latestItemId: r.item_id,
            translatedPreview,
            latestAuthorType: r.author_type,
            latestSourceLocale,
          })
        }

        if (input.translate && options?.db && isTranslationConfigured()) {
          const missingEntries = [...latestMap.entries()].filter(([, meta]) => !meta.translatedPreview)
          if (missingEntries.length) {
            const { rows: missingContents } = await runtime.pool.query<{ id: string; content: Content }>(
              `SELECT i.id, i.content
               FROM conversation_item i
               JOIN conversation c ON c.id = i.conversation_id
               WHERE c.org_id = $1 AND i.id = ANY($2::text[])`,
              [orgId, missingEntries.map(([, meta]) => meta.latestItemId)],
            )
            if (missingContents.length) {
              const glossary = await loadInboxGlossary(runtime, orgId)
              const translated = await translateConversationItems({
                db: options.db,
                orgId,
                rows: missingContents,
                targetLocale: workingLocale,
                glossary,
              })
              for (const [convId, meta] of missingEntries) {
                const hit = translated.get(meta.latestItemId)
                if (hit?.status !== 'ready') continue
                meta.translatedPreview = extractPreviewFromParts(hit.payload.parts)
                if (hit.sourceLocale) {
                  if (!meta.latestSourceLocale) meta.latestSourceLocale = hit.sourceLocale
                  if (meta.latestAuthorType === 'customer') {
                    const norm = normalizeLanguageCode(hit.sourceLocale)
                    if (norm) customerLocaleMap.set(convId, norm)
                  }
                }
                latestMap.set(convId, meta)
              }
            }
          }
        }
      }
    } catch {
      // Graceful if minimal PGlite test schema omits translation tables/columns.
    }
  }

  return {
    items: items.map((row) => {
      const latest = latestMap.get(row.id)
      const derivedCustomerLocale = customerLocaleMap.get(row.id) ?? null
      return {
        ...conversationResult(row),
        customerLocale: derivedCustomerLocale,
        ...(latest
          ? {
              latestItemId: latest.latestItemId,
              translatedPreview: latest.translatedPreview,
              ...(latest.translatedPreview && workingLocale ? { translatedPreviewLocale: workingLocale } : {}),
            }
          : {}),
        customer: {
          id: row.user_id,
          name: row.customer_name,
          image: row.customer_image,
          isAnonymous: row.customer_is_anonymous ?? false,
        },
      }
    }),
    nextCursor: nextCursorPayload ? Buffer.from(JSON.stringify(nextCursorPayload)).toString('base64url') : null,
  }
}

export async function readInbox(
  runtime: InboxRuntime,
  orgId: string,
  id: string,
  page: z.infer<typeof pageInput>,
  userId?: string,
  options?: { db?: TranslationCacheDb },
) {
  const requestedItemIds = [...new Set(page.itemIds?.split(',').map(id => id.trim()).filter(id => id.length > 0 && id.length <= 100))].slice(0, 20)
  let resolvedWorkingLocale: string | null = null

  const result = await transaction(
    runtime,
    async (client) => {
      const {
        rows: [row],
      } = await client.query<ConversationRow>(
        `SELECT c.*, ${takeoverPendingSql} AS takeover_pending,
           a.name AS assignee_name, a.image AS assignee_image
         FROM conversation c
         LEFT JOIN "user" a ON a.id = c.assignee_user_id
         WHERE c.id=$1 AND c.org_id=$2 AND c.last_seq>0`,
        [id, orgId],
      )
      if (!row) agentError(404, 'conversation_not_found', 'Conversation not found')
      const {
        rows: [customerRow],
      } = await client.query<{
        id: string
        name: string | null
        image: string | null
        locale: string | null
        isAnonymous: boolean
        email: string | null
      }>(
        'SELECT id,name,image,locale,coalesce(is_anonymous,false) AS "isAnonymous",email FROM "user" WHERE id=$1',
        [row.user_id],
      )
      let resolvedCustomerEmail: string | null = null
      if (customerRow && !customerRow.isAnonymous) {
        if (isPlaceholderExternalEmail(customerRow.email)) {
          const { rows: [extRow] } = await client.query<{ email: string | null }>(
            'SELECT email FROM external_identity WHERE org_id=$1 AND user_id=$2 AND email IS NOT NULL ORDER BY synced_at DESC LIMIT 1',
            [orgId, row.user_id],
          )
          resolvedCustomerEmail = extRow?.email && !isPlaceholderExternalEmail(extRow.email) ? extRow.email : null
        } else {
          resolvedCustomerEmail = customerRow.email
        }
      }
      const contactEmail = customerRow?.isAnonymous && typeof row.metadata?.contact?.email === 'string' && row.metadata.contact.email.trim()
        ? row.metadata.contact.email.trim()
        : null
      const customer = customerRow
        ? {
            id: customerRow.id,
            name: customerRow.name,
            image: customerRow.image,
            isAnonymous: customerRow.isAnonymous,
            email: resolvedCustomerEmail,
            contactEmail,
          }
        : customerRow
      const ascending = requestedItemIds.length > 0 || page.afterSeq !== undefined
      const { rows } = requestedItemIds.length > 0
        ? await client.query(
            `SELECT i.*,u.name AS author_name,u.image AS author_image,u.is_anonymous AS author_is_anonymous
             FROM conversation_item i
             LEFT JOIN "user" u ON u.id=i.author_user_id
             WHERE i.conversation_id=$1 AND i.id=ANY($2::text[])
             ORDER BY i.seq ASC`,
            [id, requestedItemIds],
          )
        : await client.query(
            `SELECT i.*,u.name AS author_name,u.image AS author_image,u.is_anonymous AS author_is_anonymous
             FROM conversation_item i
             LEFT JOIN "user" u ON u.id=i.author_user_id
             WHERE i.conversation_id=$1 AND ($2::bigint IS NULL OR i.seq${ascending ? '>' : '<'}$2)
             ORDER BY i.seq ${ascending ? 'ASC' : 'DESC'}
             LIMIT $3`,
            [id, page.afterSeq ?? page.beforeSeq ?? null, page.limit + 1],
          )
      const items = requestedItemIds.length > 0 ? rows : rows.slice(0, page.limit)
      if (!ascending) items.reverse()
      const { rows: emailTasks } = await client.query(
        `SELECT item_id,status,result,manual_retry,delivery_mode FROM scheduled_task
         WHERE kind='inbox_email' AND ref_id=$1`,
        [id],
      )

      let workingLocale: string | null = normalizeLanguageCode(page.locale) ?? normalizeLocale(page.locale)
      if (!workingLocale && userId) {
        const { rows: [pref] } = await client.query<{ locale: string | null }>(
          'SELECT mp.locale FROM member_preference mp JOIN member m ON m.id=mp.member_id WHERE m.organization_id=$1 AND m.user_id=$2 LIMIT 1',
          [orgId, userId],
        )
        workingLocale = normalizeLocale(pref?.locale)
      }
      if (!workingLocale) {
        const { rows: [orgMeta] } = await client.query<{ metadata: string | null }>(
          'SELECT metadata FROM organization WHERE id=$1 LIMIT 1',
          [orgId],
        )
        workingLocale = resolveMultilingual(orgMeta?.metadata).defaultLocale
      }
      resolvedWorkingLocale = workingLocale

      const itemIds = items.map(i => i.id)
      const transMap = new Map<string, { locale: string; sourceLocale: string | null; translatedParts: unknown; updatedAt: Date }>()
      let derivedCustomerLocale: string | null = null
      try {
        if (workingLocale && itemIds.length) {
          const { rows: transRows } = await client.query(
            `SELECT entity_id AS item_id,locale,source_locale,payload->'parts' AS translated_parts,updated_at FROM content_translation
             WHERE entity_type='conversation_item' AND locale=$1 AND entity_id=ANY($2::text[]) AND status='ready'`,
            [workingLocale, itemIds],
          )
          for (const tr of transRows) {
            transMap.set(tr.item_id, {
              locale: tr.locale,
              sourceLocale: tr.source_locale,
              translatedParts: tr.translated_parts,
              updatedAt: tr.updated_at,
            })
          }
        }
        const { rows: [latestCustomerTrans] } = await client.query<{ source_locale: string | null }>(
          `SELECT t.source_locale
           FROM conversation_item i
           JOIN content_translation t
             ON t.entity_type = 'conversation_item'
            AND t.entity_id = i.id
            AND t.status = 'ready'
            AND t.source_locale IS NOT NULL
           WHERE i.conversation_id = $1
             AND i.author_type = 'customer'
           ORDER BY i.seq DESC, t.updated_at DESC
           LIMIT 1`,
          [id],
        )
        derivedCustomerLocale = normalizeLanguageCode(latestCustomerTrans?.source_locale) ?? null
        if (workingLocale && hasSamplePrefix(row.title)) {
          const now = new Date()
          for (const item of items) {
            if (transMap.has(item.id)) continue
            if (item.author_type !== 'customer' && item.author_type !== 'staff' && item.author_type !== 'agent') continue
            const content = item.content as Content | null | undefined
            if (!content?.parts) continue
            const fields = extractConversationItemFields(content.parts)
            const staticHit = resolveStaticSampleTranslation('conversation_item', fields, workingLocale)
            if (!staticHit) continue
            transMap.set(item.id, {
              locale: workingLocale,
              sourceLocale: staticHit.sourceLocale,
              translatedParts: applyConversationItemFields(content.parts, staticHit.fields),
              updatedAt: now,
            })
            if (!derivedCustomerLocale && item.author_type === 'customer') {
              derivedCustomerLocale = staticHit.sourceLocale
            }
          }
        }
      } catch {
        // Graceful if minimal PGlite test schema omits content_translation.
      }

      return {
        emails: Object.fromEntries(
          emailTasks.map((task) => [
            task.item_id,
            {
              deliveryMode: task.delivery_mode,
              status: task.result ?? (task.status === 'cancelled' ? 'skipped' : 'pending'),
              canRetry: task.status === 'done' && task.result === 'failed' && !task.manual_retry,
            },
          ]),
        ),
        conversation: {
          ...conversationResult(row),
          customerLocale: derivedCustomerLocale,
        },
        customer,
        items: items.map((item) => ({
          id: item.id,
          seq: Number(item.seq),
          authorType: item.author_type,
          author: item.author_user_id
            ? {
                id: item.author_user_id,
                name: item.author_name,
                image: item.author_image,
                isAnonymous: item.author_is_anonymous ?? false,
              }
            : null,
          content: item.content,
          context: item.context,
          agentRunId: item.agent_run_id,
          translation: transMap.get(item.id) ?? null,
          createdAt: item.created_at,
        })),
        nextBeforeSeq: requestedItemIds.length === 0 && !ascending && rows.length > page.limit ? Number(items[0].seq) : null,
        nextAfterSeq: requestedItemIds.length > 0
          ? Number(row.last_seq)
          : (items.length ? Number(items.at(-1).seq) : (page.afterSeq ?? Number(row.last_seq))),
        hasMore: requestedItemIds.length === 0 && rows.length > page.limit,
      }
    },
    true,
  )

  if (page.translate && options?.db && resolvedWorkingLocale && isTranslationConfigured()) {
    const missingRows = result.items
      .filter(i => !i.translation && (i.authorType === 'customer' || i.authorType === 'staff' || i.authorType === 'agent'))
      .map(i => ({ id: i.id, content: i.content as Content }))
    if (missingRows.length) {
      try {
        const glossary = await loadInboxGlossary(runtime, orgId)
        const translated = await translateConversationItems({
          db: options.db,
          orgId,
          rows: missingRows,
          targetLocale: resolvedWorkingLocale,
          glossary,
        })
        for (const item of result.items) {
          const hit = translated.get(item.id)
          if (!hit || hit.status !== 'ready') continue
          item.translation = {
            locale: resolvedWorkingLocale,
            sourceLocale: hit.sourceLocale,
            translatedParts: hit.payload.parts,
            updatedAt: hit.updatedAt ? new Date(hit.updatedAt) : new Date(),
          }
        }
        for (let i = result.items.length - 1; i >= 0; i--) {
          const item = result.items[i]!
          if (item.authorType !== 'customer') continue
          const src = normalizeLanguageCode(item.translation?.sourceLocale)
          if (src) {
            result.conversation.customerLocale = src
            break
          }
        }
      } catch {
        // Non-fatal translation hydration failure
      }
    }
  }

  // Opening a conversation automatically marks unread mentions for this user as read.
  if (userId && requestedItemIds.length === 0) {
    await runtime.pool.query(
      `UPDATE inbox_mention
       SET read_at = clock_timestamp()
       WHERE org_id = $1 AND conversation_id = $2 AND mentioned_user_id = $3 AND read_at IS NULL`,
      [orgId, id, userId],
    )
  }

  return result
}

export async function listMentions(
  runtime: InboxRuntime,
  orgId: string,
  userId: string,
  input: z.infer<typeof mentionsInput>,
) {
  const signature = createHash('sha256').update(JSON.stringify([input.filter])).digest('hex')
  const values: unknown[] = [orgId, userId]
  const bind = (value: unknown) => {
    values.push(value)
    return `$${values.length}`
  }

  const innerConditions = ['m.org_id = $1', 'm.mentioned_user_id = $2']
  if (input.filter === 'unread') innerConditions.push('m.read_at IS NULL')

  let outerCursorSql = ''
  if (input.cursor) {
    let cursor
    try {
      cursor = z
        .tuple([z.iso.datetime(), z.uuid(), z.literal(signature)])
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
    } catch {
      agentError(422, 'invalid_cursor', 'Cursor does not match this query')
    }
    outerCursorSql = `WHERE (latest.created_at, latest.mention_id) < (${bind(cursor[0])}::timestamptz, ${bind(cursor[1])}::uuid)`
  }

  const { rows } = await runtime.pool.query<{
    mention_id: string
    item_id: string
    item_seq: string | number
    read_at: Date | null
    created_at: Date
    cursor_time: string
    content: { parts?: { type?: string; text?: string }[] }
    author_id: string
    author_name: string | null
    author_image: string | null
    conversation_id: string
    conversation_title: string | null
    conversation_status: ConversationRow['status']
    conversation_priority: number
    assignee_user_id: string | null
    assignee_name: string | null
    assignee_image: string | null
    customer_id: string
    customer_name: string | null
    customer_image: string | null
    customer_is_anonymous: boolean | null
  }>(
    `SELECT * FROM (
       SELECT DISTINCT ON (m.conversation_id)
         m.id AS mention_id,
         m.item_id,
         i.seq AS item_seq,
         m.read_at,
         m.created_at,
         to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
         i.content,
         m.author_user_id AS author_id,
         au.name AS author_name,
         au.image AS author_image,
         c.id AS conversation_id,
         c.title AS conversation_title,
         c.status AS conversation_status,
         c.priority AS conversation_priority,
         c.assignee_user_id,
         asg.name AS assignee_name,
         asg.image AS assignee_image,
         c.user_id AS customer_id,
         cu.name AS customer_name,
         cu.image AS customer_image,
         cu.is_anonymous AS customer_is_anonymous
       FROM inbox_mention m
       JOIN conversation_item i ON i.id = m.item_id
       JOIN conversation c ON c.id = m.conversation_id AND c.org_id = m.org_id
       LEFT JOIN "user" au ON au.id = m.author_user_id
       LEFT JOIN "user" asg ON asg.id = c.assignee_user_id
       LEFT JOIN "user" cu ON cu.id = c.user_id
       WHERE ${innerConditions.join(' AND ')}
       ORDER BY m.conversation_id, m.created_at DESC, m.id DESC
     ) latest
     ${outerCursorSql}
     ORDER BY latest.created_at DESC, latest.mention_id DESC
     LIMIT ${bind(input.limit + 1)}`,
    values,
  )

  const items = rows.slice(0, input.limit)
  const last = items.at(-1)

  return {
    items: items.map((row) => ({
      mentionId: row.mention_id,
      itemId: row.item_id,
      itemSeq: Number(row.item_seq),
      readAt: row.read_at,
      createdAt: row.created_at,
      noteText: row.content?.parts?.find((part) => part.type === 'text')?.text ?? '',
      author: {
        id: row.author_id,
        name: row.author_name,
        image: row.author_image,
      },
      conversation: {
        id: row.conversation_id,
        title: row.conversation_title,
        status: row.conversation_status,
        priority: row.conversation_priority ? ('high' as const) : ('normal' as const),
        assignee: row.assignee_user_id
          ? { id: row.assignee_user_id, name: row.assignee_name, image: row.assignee_image }
          : null,
      },
      customer: {
        id: row.customer_id,
        name: row.customer_name,
        image: row.customer_image,
        isAnonymous: row.customer_is_anonymous ?? false,
      },
    })),
    nextCursor:
      rows.length > input.limit && last
        ? Buffer.from(JSON.stringify([last.cursor_time, last.mention_id, signature])).toString('base64url')
        : null,
  }
}

export async function listInboxMembers(runtime: InboxRuntime, orgId: string) {
  const { rows } = await runtime.pool.query<{
    id: string
    name: string | null
    image: string | null
    role: string
  }>(
    `SELECT u.id, u.name, u.image, m.role
     FROM member m
     JOIN "user" u ON u.id = m.user_id
     WHERE m.organization_id = $1
       AND m.suspended_at IS NULL
       AND coalesce(u.is_anonymous, false) = false
       AND coalesce(u.banned, false) = false
       AND string_to_array(m.role, ',') && ARRAY['owner', 'manager', 'contributor']
     ORDER BY
       CASE
         WHEN 'owner' = ANY(string_to_array(m.role, ',')) THEN 0
         WHEN 'manager' = ANY(string_to_array(m.role, ',')) THEN 1
         ELSE 2
       END,
       lower(coalesce(u.name, u.email, u.id)) ASC`,
    [orgId],
  )
  return {
    items: rows.map((row) => {
      const roles = row.role.split(',').map((part) => part.trim())
      const normalized = roles.includes('owner')
        ? ('owner' as const)
        : roles.includes('manager')
          ? ('manager' as const)
          : ('contributor' as const)
      return {
        id: row.id,
        name: row.name,
        image: row.image,
        role: normalized,
      }
    }),
  }
}
