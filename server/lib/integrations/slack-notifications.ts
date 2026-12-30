import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  board,
  changelog,
  integrationConnection,
  normalizeSlackSettings,
  organization,
  post,
  postExternalLink,
  user,
} from '../../db/schemas'
import { resolveMultilingual } from '../../../shared/utils/multilingual'
import { buildPostLink } from '../../utils/post-link-builder'
import { decryptCredentials } from './crypto'
import { classifySlackError, slackApi } from './slack-client'

type DrizzleLike = ReturnType<typeof useDB>

type SlackPosterFn = (botToken: string, payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; needed?: string }>

interface NotifyOptions {
  db?: DrizzleLike
  slackPoster?: SlackPosterFn
}

interface CopyBundle {
  newFeedbackHeader: string
  privateBadge: string
  statusLoopHeader: string
  statusLoopBody: (title: string, statusLabel: string) => string
  doneLoopHeader: string
  doneLoopBody: (title: string) => string
  changelogPublishedHeader: string
  viewInFeedLog: string
  boardLabel: string
  authorLabel: string
  statusNames: Record<string, string>
}

function copyForLocale(locale: string): CopyBundle {
  if (locale === 'zh' || locale === 'zh-TW') {
    return {
      newFeedbackHeader: '新反馈提交',
      privateBadge: '🔒 私密',
      statusLoopHeader: '反馈状态已更新',
      statusLoopBody: (title, statusLabel) => `之前关联的反馈《${title}》状态已更新为「${statusLabel}」。`,
      doneLoopHeader: '反馈已上线完成',
      doneLoopBody: title => `好消息！之前关联的反馈《${title}》状态已更新为「已完成（Done）」。`,
      changelogPublishedHeader: '更新日志已发布',
      viewInFeedLog: '在 FeedLog 中查看',
      boardLabel: '板块',
      authorLabel: '提交人',
      statusNames: { open: '待处理', planned: '已规划', in_progress: '进行中', done: '已完成' },
    }
  }
  return {
    newFeedbackHeader: 'New feedback submitted',
    privateBadge: '🔒 Private',
    statusLoopHeader: 'Feedback status updated',
    statusLoopBody: (title, statusLabel) => `The linked feedback "${title}" is now *${statusLabel}*.`,
    doneLoopHeader: 'Feedback completed',
    doneLoopBody: title => `Good news! The linked feedback "${title}" has been marked as Done.`,
    changelogPublishedHeader: 'Changelog published',
    viewInFeedLog: 'View in FeedLog',
    boardLabel: 'Board',
    authorLabel: 'Author',
    statusNames: { open: 'Open', planned: 'Planned', in_progress: 'In Progress', done: 'Done' },
  }
}

async function resolveOrgContextForNotify(db: DrizzleLike, orgId: string) {
  const [org] = await db
    .select({ slug: organization.slug, metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1)
  if (!org) return null
  const defaultLocale = resolveMultilingual(org.metadata).defaultLocale
  return { slug: org.slug, defaultLocale }
}

async function postSlackCard(
  db: DrizzleLike,
  conn: typeof integrationConnection.$inferSelect,
  payload: Record<string, unknown>,
  slackPoster?: SlackPosterFn,
): Promise<boolean> {
  let botToken = ''
  try {
    const creds = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted)
    botToken = creds.botToken || ''
  } catch {
    return false
  }
  if (!botToken) return false

  const res = slackPoster
    ? await slackPoster(botToken, payload)
    : await slackApi('chat.postMessage', botToken, payload)

  if (!res.ok) {
    console.warn('[slack] chat.postMessage failed', {
      connectionId: conn.id,
      channel: payload.channel,
      error: res.error,
    })
    const kind = classifySlackError(res.error)
    if (kind === 'auth_error') {
      const statusReason = res.error === 'missing_scope' && res.needed
        ? `missing_scope:${res.needed}`
        : (res.error || 'auth_error')
      await db
        .update(integrationConnection)
        .set({ status: 'error', statusReason, updatedAt: new Date() })
        .where(eq(integrationConnection.id, conn.id))
    } else if (kind === 'channel_error' && typeof payload.channel === 'string') {
      const chId = payload.channel
      const settings = normalizeSlackSettings(conn.settings)
      const isNotifyChannel = settings.feedbackNotifyChannelIds.includes(chId)
        || settings.changelogNotifyChannelIds.includes(chId)
      if (isNotifyChannel && !settings.unreadyNotifyChannelIds.includes(chId)) {
        const nextSettings = {
          ...settings,
          unreadyNotifyChannelIds: [...settings.unreadyNotifyChannelIds, chId],
        }
        conn.settings = nextSettings
        await db
          .update(integrationConnection)
          .set({ settings: nextSettings, updatedAt: new Date() })
          .where(eq(integrationConnection.id, conn.id))
      }
    }
    return false
  }
  return true
}

export async function notifySlackFeedbackCreated(
  input: { orgId: string; postId: string; requestOrigin?: string },
  options: NotifyOptions = {},
): Promise<void> {
  const db = options.db ?? useDB()
  const org = await resolveOrgContextForNotify(db, input.orgId)
  if (!org) return

  const connections = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.orgId, input.orgId),
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.status, 'active'),
    ))
  if (!connections.length) return

  const [fb] = await db
    .select({
      id: post.id,
      slug: post.slug,
      title: post.title,
      excerpt: post.excerpt,
      content: post.content,
      boardId: post.boardId,
      visibility: post.visibility,
      authorName: user.name,
    })
    .from(post)
    .leftJoin(user, eq(user.id, post.authorId))
    .where(and(eq(post.id, input.postId), eq(post.orgId, input.orgId)))
    .limit(1)
  if (!fb) return

  const isPrivate = fb.visibility === 'private'

  let boardName: string | null = null
  if (fb.boardId) {
    const [b] = await db.select({ name: board.name }).from(board).where(eq(board.id, fb.boardId)).limit(1)
    boardName = b?.name ?? null
  }

  const copy = copyForLocale(org.defaultLocale)
  const headerLine = isPrivate
    ? `*${copy.newFeedbackHeader}* · ${copy.privateBadge}`
    : `*${copy.newFeedbackHeader}*`
  const fallbackText = isPrivate
    ? `${copy.newFeedbackHeader} (${copy.privateBadge}): ${fb.title}`
    : `${copy.newFeedbackHeader}: ${fb.title}`
  const linkUrl = buildPostLink(org.slug, `/p/${fb.slug}`, input.requestOrigin)
  const snippet = (fb.excerpt || fb.content || '').replace(/\s+/g, ' ').trim().slice(0, 220)
  const metaParts = [
    boardName ? `*${copy.boardLabel}:* ${boardName}` : null,
    fb.authorName ? `*${copy.authorLabel}:* ${fb.authorName}` : null,
  ].filter(Boolean).join('  ·  ')

  for (const conn of connections) {
    const settings = normalizeSlackSettings(conn.settings)
    if (!settings.notifyEvents.feedbackNewPost || !settings.feedbackNotifyChannelIds.length) continue

    for (const channelId of settings.feedbackNotifyChannelIds) {
      if (isPrivate && settings.notifyChannelMeta[channelId]?.isExtShared) continue
      await postSlackCard(db, conn, {
        channel: channelId,
        text: fallbackText,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `${headerLine}\n<${linkUrl}|*${fb.title}*>${snippet ? `\n${snippet}` : ''}`,
            },
          },
          ...(metaParts ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: metaParts }] }] : []),
          {
            type: 'actions',
            elements: [{
              type: 'button',
              text: { type: 'plain_text', text: copy.viewInFeedLog },
              url: linkUrl,
            }],
          },
        ],
      }, options.slackPoster)
    }
  }
}

const LOOPBACK_STATUSES = new Set(['planned', 'in_progress', 'done'])

/**
 * Creator thread loop-back: replies to linked original Slack threads whenever a
 * Feedback item transitions to Planned, In Progress, or Done (across merged posts).
 * Idempotent per status via `last_notified_status` (and `done_notified_at` for Done).
 */
export async function notifySlackFeedbackStatusChanged(
  input: {
    orgId: string
    postId: string
    previousStatus: string
    newStatus: string
    requestOrigin?: string
  },
  options: NotifyOptions = {},
): Promise<void> {
  if (input.previousStatus === input.newStatus) return
  if (!LOOPBACK_STATUSES.has(input.newStatus)) return

  const db = options.db ?? useDB()
  const org = await resolveOrgContextForNotify(db, input.orgId)
  if (!org) return

  const [fb] = await db
    .select({ id: post.id, slug: post.slug, title: post.title, status: post.status, visibility: post.visibility })
    .from(post)
    .where(and(eq(post.id, input.postId), eq(post.orgId, input.orgId)))
    .limit(1)
  if (!fb) return
  if (fb.visibility === 'private') return

  const connections = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.orgId, input.orgId),
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.status, 'active'),
    ))
  if (!connections.length) return
  const connById = new Map(connections.map(c => [c.id, c]))

  const familyRaw = await db.execute<{ id: string }>(sql`
    WITH RECURSIVE family AS (
      SELECT id FROM post WHERE id = ${input.postId}::uuid AND org_id = ${input.orgId}
      UNION ALL
      SELECT p.id FROM post p JOIN family f ON p.merged_to = f.id WHERE p.org_id = ${input.orgId}
    )
    SELECT id FROM family
  `)
  const familyList = Array.isArray(familyRaw)
    ? (familyRaw as Array<{ id: string }>)
    : ((familyRaw as { rows?: Array<{ id: string }> }).rows ?? [])
  const familyIds = familyList.map(r => r.id)
  if (!familyIds.length) return

  const links = await db
    .select()
    .from(postExternalLink)
    .where(and(
      eq(postExternalLink.orgId, input.orgId),
      eq(postExternalLink.provider, 'slack'),
      inArray(postExternalLink.postId, familyIds),
    ))

  if (!links.length) return

  const copy = copyForLocale(org.defaultLocale)
  const linkUrl = buildPostLink(org.slug, `/p/${fb.slug}`, input.requestOrigin)
  const isDone = input.newStatus === 'done'
  const nextLabel = copy.statusNames[input.newStatus] ?? input.newStatus
  const header = isDone ? copy.doneLoopHeader : copy.statusLoopHeader
  const body = isDone ? copy.doneLoopBody(fb.title) : copy.statusLoopBody(fb.title, nextLabel)

  for (const link of links) {
    if (!link.connectionId || !link.externalChannelId) continue
    if (link.lastNotifiedStatus === input.newStatus) continue
    if (isDone && link.doneNotifiedAt !== null) continue

    const conn = connById.get(link.connectionId)
    if (!conn) continue
    const settings = normalizeSlackSettings(conn.settings)
    if (!settings.fbDoneLoopEnabled) continue

    // Atomically claim this status transition before posting to Slack so concurrent
    // status-change workers cannot send duplicate notifications to the same thread.
    const claimed = await db
      .update(postExternalLink)
      .set({
        lastNotifiedStatus: input.newStatus,
        ...(isDone ? { doneNotifiedAt: new Date() } : {}),
      })
      .where(and(
        eq(postExternalLink.id, link.id),
        sql`${postExternalLink.lastNotifiedStatus} IS DISTINCT FROM ${input.newStatus}`,
        ...(isDone ? [sql`${postExternalLink.doneNotifiedAt} IS NULL`] : []),
      ))
      .returning({ id: postExternalLink.id })

    if (!claimed.length) continue

    const sent = await postSlackCard(db, conn, {
      channel: link.externalChannelId,
      ...(link.externalThreadId ? { thread_ts: link.externalThreadId } : {}),
      text: `${body} ${linkUrl}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${header}*\n${body}`,
          },
        },
        {
          type: 'actions',
          elements: [{
            type: 'button',
            text: { type: 'plain_text', text: copy.viewInFeedLog },
            url: linkUrl,
          }],
        },
      ],
    }, options.slackPoster)

    if (!sent) {
      // Release the claim if Slack delivery failed so a subsequent retry can still notify.
      await db
        .update(postExternalLink)
        .set({
          lastNotifiedStatus: link.lastNotifiedStatus,
          ...(isDone ? { doneNotifiedAt: link.doneNotifiedAt } : {}),
        })
        .where(and(
          eq(postExternalLink.id, link.id),
          eq(postExternalLink.lastNotifiedStatus, input.newStatus),
        ))
        .catch(() => {})
    }
  }
}

/**
 * Changelog broadcast: fans out to all configured `changelogNotifyChannelIds`
 * ONLY on first formal publish (`!input.isUpdate`), preventing typo-fix spam.
 */
export async function notifySlackChangelogPublished(
  input: { orgId: string; changelogId: string; isUpdate: boolean; requestOrigin?: string },
  options: NotifyOptions = {},
): Promise<void> {
  if (input.isUpdate) return

  const db = options.db ?? useDB()
  const org = await resolveOrgContextForNotify(db, input.orgId)
  if (!org) return

  const connections = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.orgId, input.orgId),
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.status, 'active'),
    ))
  if (!connections.length) return

  const [cl] = await db
    .select({
      id: changelog.id,
      slug: changelog.slug,
      title: changelog.publishedTitle,
      fallbackTitle: changelog.title,
      content: changelog.publishedContent,
    })
    .from(changelog)
    .where(and(eq(changelog.id, input.changelogId), eq(changelog.orgId, input.orgId)))
    .limit(1)
  if (!cl) return

  const copy = copyForLocale(org.defaultLocale)
  const title = cl.title || cl.fallbackTitle
  const linkUrl = buildPostLink(org.slug, `/changelog/${cl.slug}`, input.requestOrigin)
  const header = copy.changelogPublishedHeader
  const excerpt = (cl.content || '').replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220)

  for (const conn of connections) {
    const settings = normalizeSlackSettings(conn.settings)
    if (!settings.notifyEvents.changelogPublished || !settings.changelogNotifyChannelIds.length) continue

    for (const channelId of settings.changelogNotifyChannelIds) {
      await postSlackCard(db, conn, {
        channel: channelId,
        text: `${header}: ${title}`,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*${header}*\n<${linkUrl}|*${title}*>${excerpt ? `\n${excerpt}` : ''}`,
            },
          },
          {
            type: 'actions',
            elements: [{
              type: 'button',
              text: { type: 'plain_text', text: copy.viewInFeedLog },
              url: linkUrl,
            }],
          },
        ],
      }, options.slackPoster)
    }
  }
}
