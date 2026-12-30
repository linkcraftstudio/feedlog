import { summarizeHandoffQuestion } from './email-context'
import { normalizeLocale, type LocaleCode } from '../../../shared/constants/locales'
import { resolveMultilingual } from '../../../shared/utils/multilingual'
import type { Content } from '../../../shared/agent/content'
import type { PoolClient } from 'pg'
import { uuidv7 } from 'uuidv7'
import type { InboxRuntime } from './service'
import { resolveEmailProvider, sendEmail } from '../../utils/email'
import { getEmailCopy } from '../../utils/email-i18n'
import { renderInboxHandoffEmail, type HandoffEmailContext } from '../../utils/email-templates'
import { buildPostLink } from '../../utils/post-link-builder'
import { isPlaceholderExternalEmail } from '../integrations/slack-identity'

interface HandoffNoticeMeta {
  reason?: string
  ruleId?: string
  unavailable?: boolean
}

function localizedHandoffReason(meta: HandoffNoticeMeta | undefined, locale: LocaleCode): string {
  const copy = getEmailCopy(locale).handoff
  if (meta?.reason === 'ai_paused') return copy.reasonAiPaused
  if (meta?.unavailable) return copy.reasonAiUnavailable
  if (meta?.reason === 'support_rule') {
    const categories = copy.ruleCategories as Record<string, string>
    const category = (meta.ruleId && categories[meta.ruleId]) || copy.ruleCategories.custom
    return copy.reasonSupportRule(category)
  }
  if (meta?.reason === 'user_requested') return copy.reasonUserRequested
  return copy.reasonDefault
}

export async function hasHumanSupport(client: Pick<PoolClient, 'query'>, orgId: string) {
  const { rows: [row] } = await client.query(`SELECT EXISTS(SELECT 1 FROM member m JOIN "user" u ON u.id=m.user_id
    WHERE m.organization_id=$1 AND string_to_array(m.role,',') && ARRAY['owner','manager','contributor']
    AND m.suspended_at IS NULL AND NOT coalesce(u.is_anonymous,false)) AS available`, [orgId])
  return row.available === true
}

// One durable notification per successful handoff/run. Created in the handoff transaction.
export async function scheduleHandoffEmail(client: PoolClient, runId: string, requestOrigin?: string) {
  await client.query(`INSERT INTO scheduled_task(id,kind,ref_id,schedule_at,result)
    VALUES ($1,'inbox_handoff_email',$2,clock_timestamp(),
      (coalesce((SELECT result::jsonb FROM scheduled_task WHERE kind='agent_deadline' AND ref_id=$2 AND item_id IS NULL),'{}'::jsonb) || $3::jsonb)::text)
    ON CONFLICT (kind,ref_id) WHERE item_id IS NULL DO NOTHING`, [uuidv7(), runId, JSON.stringify({ delivered: [], requestOrigin })])
}

interface HandoffEmailTask { id: string; ref_id: string; updated_at: Date }
export async function deliverHandoffEmail(runtime: InboxRuntime, task: HandoffEmailTask) {
  const { rows: [owned] } = await runtime.pool.query(`UPDATE scheduled_task SET attempts=attempts+1
    WHERE id=$1 AND status='processing' AND updated_at=$2 RETURNING attempts,result`, [task.id, task.updated_at])
  if (!owned) return
  const saved = owned.result ? JSON.parse(owned.result) : {}
  let context: HandoffEmailContext | undefined = saved.context
  const summariesByLocale: Record<string, string> = saved.summariesByLocale ?? {}
  let noticeMeta: HandoffNoticeMeta | undefined = saved.noticeMeta
  const delivered: string[] = saved.delivered ?? []
  const requestOrigin: string | undefined = saved.requestOrigin
  const finish = async (status: string, outcome: 'accepted' | 'failed' | 'skipped' = 'accepted') => {
    await runtime.pool.query(`UPDATE scheduled_task SET status=$3,result=$4,
      schedule_at=CASE WHEN $3='pending' THEN clock_timestamp()+interval '1 minute' ELSE schedule_at END,
      updated_at=clock_timestamp() WHERE id=$1 AND status='processing' AND updated_at=$2`,
    [task.id, task.updated_at, status, JSON.stringify({ delivered, requestOrigin, outcome, context, summariesByLocale, noticeMeta })])
  }
  if (owned.attempts > 3) { await finish('done', 'failed'); return }
  try {
    if (resolveEmailProvider().name === 'console') throw new Error('Email provider unavailable')
    const { rows: [conversation] } = await runtime.pool.query(`SELECT c.id,c.org_id,c.user_id,o.name,o.slug,o.metadata AS org_metadata,u.name AS customer_name,u.email AS customer_email,u.is_anonymous,nullif(btrim(c.metadata->'contact'->>'email'),'') AS contact_email,i.seq AS handoff_seq,i.content AS handoff_content
      FROM agent_run r JOIN conversation c ON c.id=r.conversation_id JOIN organization o ON o.id=c.org_id
      JOIN "user" u ON u.id=c.user_id
      JOIN conversation_item i ON i.id='handoff:' || r.id::text AND i.conversation_id=c.id
      WHERE r.id=$1`, [task.ref_id])
    if (!conversation) { await finish('done', 'skipped'); return }
    const orgDefaultLocale = resolveMultilingual(conversation.org_metadata).defaultLocale
    const { rows: recipients } = await runtime.pool.query<{ id: string; email: string; pref_locale: string | null; user_locale: string | null }>(`SELECT DISTINCT u.id,u.email,mp.locale AS pref_locale,u.locale AS user_locale
      FROM member m
      JOIN "user" u ON u.id=m.user_id
      LEFT JOIN member_preference mp ON mp.member_id=m.id
      WHERE m.organization_id=$1 AND string_to_array(m.role,',') && ARRAY['owner'] AND m.suspended_at IS NULL
      AND NOT coalesce(u.is_anonymous,false) AND nullif(btrim(u.email),'') IS NOT NULL`, [conversation.org_id])
    let orderedMessages: { author_type: string; content: Content }[] | null = null
    const loadMessages = async () => {
      if (orderedMessages) return orderedMessages
      const { rows: messages } = await runtime.pool.query<{ author_type: string; content: Content }>(`SELECT author_type,content FROM conversation_item
        WHERE conversation_id=$1 AND seq<$2 AND author_type IN ('customer','agent','staff') ORDER BY seq DESC LIMIT 12`, [conversation.id, conversation.handoff_seq])
      orderedMessages = [...messages].reverse()
      return orderedMessages
    }
    if (!noticeMeta) {
      const notice = conversation.handoff_content?.parts?.find((part: { kind?: string }) => part.kind === 'handoff')
      const unavailable = notice?.reason === 'ai_error' || notice?.reason === 'ai_paused'
      noticeMeta = { reason: notice?.reason, ruleId: notice?.rule?.id, unavailable }
    }
    if (!context) {
      const reversed = await loadMessages()
      const last = [...reversed].reverse().find(message => message.author_type === 'customer')
      const baseSummary = noticeMeta.unavailable ? '' : await summarizeHandoffQuestion(reversed, orgDefaultLocale)
      if (!noticeMeta.unavailable && baseSummary) summariesByLocale[orgDefaultLocale] = baseSummary
      let customerEmail: string | undefined
      if (conversation.is_anonymous) {
        customerEmail = conversation.contact_email || undefined
      } else if (isPlaceholderExternalEmail(conversation.customer_email)) {
        const { rows: [extRow] } = await runtime.pool.query<{ email: string | null }>(
          'SELECT email FROM external_identity WHERE org_id=$1 AND user_id=$2 AND email IS NOT NULL ORDER BY synced_at DESC LIMIT 1',
          [conversation.org_id, conversation.user_id],
        )
        customerEmail = extRow?.email && !isPlaceholderExternalEmail(extRow.email) ? extRow.email : undefined
      } else {
        customerEmail = conversation.customer_email || undefined
      }
      context = {
        customerName: conversation.is_anonymous ? getEmailCopy(orgDefaultLocale).handoff.visitorName : (conversation.customer_name?.trim() || getEmailCopy(orgDefaultLocale).handoff.customerFallbackName).slice(0, 100),
        customerEmail,
        reason: localizedHandoffReason(noticeMeta, orgDefaultLocale),
        summary: baseSummary,
        lastMessage: (last?.content.parts.filter(part => part.type === 'text').map(part => part.text).join('\n') || '').slice(0, 1200),
        imageCount: last?.content.parts.filter(part => part.type === 'image').length ?? 0,
      }
      await runtime.pool.query(`UPDATE scheduled_task SET result=$3 WHERE id=$1 AND status='processing' AND updated_at=$2`,
        [task.id, task.updated_at, JSON.stringify({ delivered, requestOrigin, context, summariesByLocale, noticeMeta })])
    }
    const url = buildPostLink(conversation.slug, `/dashboard/inbox?conversationId=${encodeURIComponent(conversation.id)}`, requestOrigin)
    let failed = false
    for (const recipient of recipients) {
      if (delivered.includes(recipient.id)) continue
      try {
        const recipientLocale = normalizeLocale(recipient.pref_locale) ?? normalizeLocale(recipient.user_locale) ?? orgDefaultLocale
        let summary = context.summary
        if (!noticeMeta.unavailable) {
          if (summariesByLocale[recipientLocale] !== undefined) {
            summary = summariesByLocale[recipientLocale]
          } else {
            const generated = await summarizeHandoffQuestion(await loadMessages(), recipientLocale)
            summariesByLocale[recipientLocale] = generated || context.summary || ''
            summary = summariesByLocale[recipientLocale]
          }
        }
        const customerName = conversation.is_anonymous
          ? getEmailCopy(recipientLocale).handoff.visitorName
          : (conversation.customer_name?.trim() || getEmailCopy(recipientLocale).handoff.customerFallbackName).slice(0, 100)
        const reason = localizedHandoffReason(noticeMeta, recipientLocale)
        await sendEmail({ to: recipient.email, idempotencyKey: `inbox-handoff/${task.ref_id}/${recipient.id}`, fromName: conversation.name,
          ...renderInboxHandoffEmail({ ...context, customerName, reason, summary, productName: conversation.name, url, locale: recipientLocale }) })
        delivered.push(recipient.id)
        // Save each successful recipient so retries do not resend the whole batch.
        await runtime.pool.query(`UPDATE scheduled_task SET result=$3 WHERE id=$1 AND status='processing' AND updated_at=$2`,
          [task.id, task.updated_at, JSON.stringify({ delivered, requestOrigin, context, summariesByLocale, noticeMeta })])
      } catch { failed = true }
    }
    await finish(failed && owned.attempts < 3 ? 'pending' : 'done', failed ? 'failed' : 'accepted')
    if (failed) console.warn('[inbox] Handoff notification delivery failed', { taskId: task.id, attempt: owned.attempts })
  } catch {
    await finish(owned.attempts < 3 ? 'pending' : 'done', 'failed')
    console.warn('[inbox] Handoff notification unavailable', { taskId: task.id, attempt: owned.attempts })
  }
}
