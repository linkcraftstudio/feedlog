import { and, eq, inArray } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Content } from '../../../shared/agent/content'
import { integrationChannelBinding, integrationConnection, organization, user } from '../../db/schemas'
import type { ConversationMetadata } from '../../db/schemas/widget'
import { buildPostLink } from '../../utils/post-link-builder'
import { decryptCredentials } from './crypto'
import { classifySlackError, slackApi } from './slack-client'

type DrizzleLike = ReturnType<typeof useDB>

export interface DeliverSlackReplyInput {
  orgId: string
  conversationId: string
  itemId: string
  staffUserId: string
  content: Content
  requestOrigin?: string
  slackPoster?: (botToken: string, payload: Record<string, unknown>) => Promise<{ ok: boolean; ts?: string; error?: string; needed?: string }>
}

export interface SlackDeliveryResult {
  status: 'sent' | 'failed'
  ts?: string
  error?: string
}

function extractSlackReplyText(content: Content, orgSlug: string, requestOrigin?: string): string {
  const lines: string[] = []
  for (const part of content.parts) {
    if (part.type === 'text' && part.text.trim()) {
      lines.push(part.text.trim())
    } else if (part.type === 'image' && part.storage_key) {
      try {
        const path = part.storage_key.startsWith('/') ? part.storage_key : `/api/files/${part.storage_key}`
        lines.push(buildPostLink(orgSlug, path, requestOrigin))
      } catch {
        // Ignore if base URL unavailable
      }
    }
  }
  return lines.join('\n').trim()
}

function resolvePublicAvatarUrl(image: string | null | undefined, orgSlug: string, requestOrigin?: string): string | undefined {
  if (!image) return undefined
  if (/^https:\/\//i.test(image)) return image
  if (image.startsWith('/api/files/')) {
    try {
      const full = buildPostLink(orgSlug, image, requestOrigin)
      if (/^https:\/\//i.test(full) && !full.includes('localhost') && !full.includes('127.0.0.1')) {
        return full
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

export async function deliverSlackInboxReply(
  pool: Pool,
  db: DrizzleLike,
  input: DeliverSlackReplyInput,
): Promise<SlackDeliveryResult> {
  const { rows: [conv] } = await pool.query<{
    channel: string | null
    metadata: ConversationMetadata | null
  }>(
    'SELECT channel, metadata FROM conversation WHERE id = $1 AND org_id = $2 LIMIT 1',
    [input.conversationId, input.orgId],
  )

  const slackMeta = conv?.metadata?.slack
  if (!conv || conv.channel !== 'slack' || !slackMeta?.channelId || !slackMeta?.threadTs) {
    return { status: 'failed', error: 'missing_slack_thread_metadata' }
  }

  let conn: typeof integrationConnection.$inferSelect | undefined
  if (slackMeta.connectionId) {
    const [byId] = await db
      .select()
      .from(integrationConnection)
      .where(and(
        eq(integrationConnection.orgId, input.orgId),
        eq(integrationConnection.provider, 'slack'),
        eq(integrationConnection.id, slackMeta.connectionId),
        inArray(integrationConnection.status, ['active', 'error']),
      ))
      .limit(1)
    conn = byId
  }
  if (!conn && slackMeta.teamId) {
    const [byTeam] = await db
      .select()
      .from(integrationConnection)
      .where(and(
        eq(integrationConnection.orgId, input.orgId),
        eq(integrationConnection.provider, 'slack'),
        eq(integrationConnection.externalAccountId, slackMeta.teamId),
        inArray(integrationConnection.status, ['active', 'error']),
      ))
      .limit(1)
    conn = byTeam
  }

  if (!conn || conn.status === 'revoked') {
    return { status: 'failed', error: 'workspace_disconnected' }
  }

  let botToken = ''
  try {
    const creds = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted)
    botToken = creds.botToken || ''
  } catch {
    return { status: 'failed', error: 'invalid_credentials' }
  }
  if (!botToken) return { status: 'failed', error: 'missing_bot_token' }

  const [staff] = await db
    .select({ name: user.name, image: user.image })
    .from(user)
    .where(eq(user.id, input.staffUserId))
    .limit(1)

  const [org] = await db
    .select({ slug: organization.slug })
    .from(organization)
    .where(eq(organization.id, input.orgId))
    .limit(1)

  const orgSlug = org?.slug || ''
  const text = extractSlackReplyText(input.content, orgSlug, input.requestOrigin)
  if (!text) return { status: 'failed', error: 'empty_reply' }

  const staffName = staff?.name?.trim()
  const iconUrl = resolvePublicAvatarUrl(staff?.image, orgSlug, input.requestOrigin)
  const payload: Record<string, unknown> = {
    channel: slackMeta.channelId,
    thread_ts: slackMeta.threadTs,
    text,
    username: staffName ? `${staffName} (via FeedLog)` : 'FeedLog Support',
    ...(iconUrl ? { icon_url: iconUrl } : {}),
  }

  let res = input.slackPoster
    ? await input.slackPoster(botToken, payload)
    : await slackApi<{ ts?: string; needed?: string }>('chat.postMessage', botToken, payload)

  // Graceful fallback: if an older installation lacks optional `chat:write.customize`,
  // retry once using the default bot identity before marking the connection as an auth error.
  if (!res.ok && res.error === 'missing_scope' && (payload.username || payload.icon_url)) {
    const fallbackPayload: Record<string, unknown> = {
      channel: slackMeta.channelId,
      thread_ts: slackMeta.threadTs,
      text,
    }
    res = input.slackPoster
      ? await input.slackPoster(botToken, fallbackPayload)
      : await slackApi<{ ts?: string; needed?: string }>('chat.postMessage', botToken, fallbackPayload)
  }

  if (!res.ok) {
    const errKind = classifySlackError(res.error)
    const statusReason = res.error === 'missing_scope' && res.needed
      ? `missing_scope:${res.needed}`
      : (res.error || 'auth_error')
    if (errKind === 'auth_error') {
      await db
        .update(integrationConnection)
        .set({ status: 'error', statusReason, updatedAt: new Date() })
        .where(eq(integrationConnection.id, conn.id))
    } else if (errKind === 'channel_error') {
      await db
        .update(integrationChannelBinding)
        .set({ isReady: false, updatedAt: new Date() })
        .where(and(
          eq(integrationChannelBinding.connectionId, conn.id),
          eq(integrationChannelBinding.externalChannelId, slackMeta.channelId),
        ))
    }
    return { status: 'failed', error: statusReason }
  }

  if (res.ts) {
    await pool.query(
      'UPDATE conversation_item SET external_message_id = $1 WHERE id = $2',
      [`${input.orgId}:slack:${slackMeta.teamId}:${slackMeta.channelId}:${res.ts}`, input.itemId],
    ).catch(() => {})
  }

  return { status: 'sent', ts: res.ts }
}
