import { and, eq, inArray } from 'drizzle-orm'
import type { Pool } from 'pg'
import { uuidv7 } from 'uuidv7'
import {
  integrationChannelBinding,
  integrationConnection,
  normalizeSlackSettings,
} from '../../db/schemas'
import type { ConversationMetadata } from '../../db/schemas/widget'
import { emitConversationEvent } from '../../utils/conversation-events'
import type { AgentRuntime } from '../agent/runtime'
import { cancelRun } from '../inbox/service'
import { syncConversationTask, syncRunTask } from '../inbox/tasks'
import { decryptCredentials } from './crypto'
import {
  extractSlackAiQuestion,
  runSlackAiReply,
  type SlackAiRunnerOptions,
} from './slack-ai'
import { resolveSlackUser, type ResolveSlackUserInput } from './slack-identity'

export interface SlackEventEnvelope {
  type?: string
  challenge?: string
  team_id?: string
  event_id?: string
  event?: {
    type?: string
    subtype?: string
    bot_id?: string
    user?: string
    channel?: string
    text?: string
    ts?: string
    thread_ts?: string
  }
}

export interface HandleSlackEventOptions {
  runtime?: Pick<AgentRuntime, 'pool'> & Partial<Pick<AgentRuntime, 'memory' | 'memoryStore' | 'publishInboxEvent'>>
  requestOrigin?: string
  slackUserInfoFetcher?: ResolveSlackUserInput['slackUserInfoFetcher']
  aiOptions?: SlackAiRunnerOptions
}

type DrizzleLike = ReturnType<typeof useDB>

const BURST_MERGE_WINDOW_MS = 5 * 60 * 1000
const SLACK_AI_DEADLINE_MS = 90_000

function cleanSlackMessageText(raw: string, botUserId?: string | null): string {
  const text = botUserId
    ? raw.replaceAll(`<@${botUserId}>`, '@FeedLog')
    : raw
  return text.replace(/\s+\n/g, '\n').trim()
}

function truncateText(text: string, maxLen: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxLen) return flat
  return `${flat.slice(0, maxLen - 1)}…`
}

export async function handleSlackEventPayload(
  db: DrizzleLike,
  pool: Pool,
  payload: SlackEventEnvelope,
  options: HandleSlackEventOptions = {},
): Promise<{ handled: boolean; reason?: string; conversationId?: string }> {
  const ev = payload.event
  if (!ev || !payload.team_id) return { handled: false, reason: 'missing_event_or_team' }

  const [conn] = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.externalAccountId, payload.team_id),
      inArray(integrationConnection.status, ['active', 'error']),
    ))
    .limit(1)

  if (!conn) return { handled: false, reason: 'connection_not_found' }

  // Workspace-level lifecycle events
  if (ev.type === 'app_uninstalled' || ev.type === 'tokens_revoked') {
    await db
      .update(integrationConnection)
      .set({ status: 'error', statusReason: ev.type, updatedAt: new Date() })
      .where(eq(integrationConnection.id, conn.id))
    return { handled: true, reason: ev.type }
  }

  if (ev.type === 'member_joined_channel' && ev.channel && ev.user && ev.user === conn.botExternalId) {
    await db
      .update(integrationChannelBinding)
      .set({ isReady: true, updatedAt: new Date() })
      .where(and(
        eq(integrationChannelBinding.connectionId, conn.id),
        eq(integrationChannelBinding.externalChannelId, ev.channel),
      ))
    const settings = normalizeSlackSettings(conn.settings)
    if (settings.unreadyNotifyChannelIds.includes(ev.channel)) {
      await db
        .update(integrationConnection)
        .set({
          settings: {
            ...settings,
            unreadyNotifyChannelIds: settings.unreadyNotifyChannelIds.filter(id => id !== ev.channel),
          },
          updatedAt: new Date(),
        })
        .where(eq(integrationConnection.id, conn.id))
    }
    return { handled: true, reason: 'bot_joined_channel' }
  }

  if ((ev.type === 'channel_left' || ev.type === 'group_left' || ev.type === 'channel_deleted' || ev.type === 'group_deleted') && ev.channel) {
    await db
      .update(integrationChannelBinding)
      .set({ isReady: false, updatedAt: new Date() })
      .where(and(
        eq(integrationChannelBinding.connectionId, conn.id),
        eq(integrationChannelBinding.externalChannelId, ev.channel),
      ))
    const settings = normalizeSlackSettings(conn.settings)
    const isNotifyChannel = settings.feedbackNotifyChannelIds.includes(ev.channel)
      || settings.changelogNotifyChannelIds.includes(ev.channel)
    if (isNotifyChannel && !settings.unreadyNotifyChannelIds.includes(ev.channel)) {
      await db
        .update(integrationConnection)
        .set({
          settings: {
            ...settings,
            unreadyNotifyChannelIds: [...settings.unreadyNotifyChannelIds, ev.channel],
          },
          updatedAt: new Date(),
        })
        .where(eq(integrationConnection.id, conn.id))
    }
    return { handled: true, reason: ev.type }
  }

  // Inbound messages: handle both `message` and `app_mention` (deduped via external_message_id)
  if ((ev.type !== 'message' && ev.type !== 'app_mention') || !ev.channel || !ev.ts) {
    return { handled: false, reason: 'ignored_event_type' }
  }

  // Noise & self-loop filter: ignore bots, self, missing user, system subtypes
  if (ev.bot_id || !ev.user || (conn.botExternalId && ev.user === conn.botExternalId)) {
    return { handled: false, reason: 'bot_or_self' }
  }
  if (ev.subtype && ev.subtype !== 'file_share' && ev.subtype !== 'thread_broadcast') {
    return { handled: false, reason: 'ignored_subtype' }
  }

  const rawText = (ev.text ?? '').trim()
  if (!rawText) return { handled: false, reason: 'empty_text' }

  const [binding] = await db
    .select()
    .from(integrationChannelBinding)
    .where(and(
      eq(integrationChannelBinding.connectionId, conn.id),
      eq(integrationChannelBinding.externalChannelId, ev.channel),
      eq(integrationChannelBinding.enabled, true),
    ))
    .limit(1)

  if (!binding) return { handled: false, reason: 'channel_not_bound' }

  let botToken = ''
  try {
    const creds = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted)
    botToken = creds.botToken || ''
  } catch {
    return { handled: false, reason: 'invalid_credentials' }
  }

  // Layer-1 Internal Member Identification (ONLY in Slack Connect shared channels)
  const isSlackConnect = binding.channelType === 'shared_external'

  const identity = await resolveSlackUser(db, {
    orgId: conn.orgId,
    botToken,
    workspaceTeamId: conn.externalAccountId,
    slackUserId: ev.user,
    slackUserInfoFetcher: options.slackUserInfoFetcher,
  })

  const isInternalColleague = isSlackConnect && identity.userTeamId === conn.externalAccountId

  const slackThreadTs = ev.thread_ts || ev.ts
  const threadKey = `${conn.externalAccountId}:${ev.channel}:${slackThreadTs}`
  const externalMsgId = `${conn.orgId}:slack:${conn.externalAccountId}:${ev.channel}:${ev.ts}`
  const cleanText = cleanSlackMessageText(rawText, conn.botExternalId) || rawText
  const { mentionsBot, question } = extractSlackAiQuestion(rawText, conn.botExternalId, ev.type)
  const settings = normalizeSlackSettings(conn.settings)
  const wantsAi = settings.aiReplyEnabled && !isInternalColleague && mentionsBot && question.length > 0

  interface PendingAiRun {
    conversationId: string
    runId: string
    triggerItemId: string
    triggerSeq: number
    threadTs: string
    isNew: boolean
  }
  let pendingAiRun: PendingAiRun | null = null
  let finalResult: { handled: boolean; reason?: string; conversationId?: string } | null = null

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    // Strict deadlock-free advisory lock order: burstKey (top-level non-AI only) -> threadKey -> conversation row.
    if (!ev.thread_ts && !wantsAi && !isInternalColleague) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`slack-burst:${conn.externalAccountId}:${ev.channel}:${ev.user}`],
      )
    }
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`slack-thread:${threadKey}`],
    )

    // 0. Workspace-wide message deduplication BEFORE routing (prevents cross-conversation duplicates)
    const { rows: [existingMsg] } = await client.query<{ conversation_id: string }>(
      'SELECT conversation_id FROM conversation_item WHERE external_message_id = $1 LIMIT 1',
      [externalMsgId],
    )
    if (existingMsg) {
      await client.query('COMMIT')
      return { handled: false, reason: 'duplicate_message', conversationId: existingMsg.conversation_id }
    }

    // 1. Try exact Thread mapping match first (supports N:1 threads merged into 1 conversation)
    const { rows: [exactConv] } = await client.query<{
      id: string
      status: string
      last_seq: string | number
      metadata: ConversationMetadata | null
      waiting_since: Date | null
    }>(
      `SELECT c.id, c.status, c.last_seq, c.metadata, c.waiting_since
       FROM conversation_external_thread t
       JOIN conversation c ON c.id = t.conversation_id
       WHERE t.org_id = $1 AND t.channel = 'slack' AND t.external_thread_key = $2
       FOR UPDATE OF c`,
      [conn.orgId, threadKey],
    )

    let targetConv = exactConv ?? null

    // 2. If top-level message (not a thread reply) and no exact match:
    if (!targetConv && !ev.thread_ts) {
      // Internal colleague top-level posts in Slack Connect never create Inbox conversations
      if (isInternalColleague) {
        await client.query('COMMIT')
        return { handled: false, reason: 'internal_colleague_top_level' }
      }

      // Trigger mode check for new threads
      if (binding.triggerMode === 'mention' && !mentionsBot) {
        await client.query('COMMIT')
        return { handled: false, reason: 'mention_required' }
      }

      // 5-minute same-user burst merge applies ONLY to non-AI human threads (AI threads are strictly 1:1 with thread_ts)
      if (!wantsAi) {
        const cutoffIso = new Date(Date.now() - BURST_MERGE_WINDOW_MS).toISOString()
        const { rows: [burstConv] } = await client.query<{
          id: string
          status: string
          last_seq: string | number
          metadata: ConversationMetadata | null
          waiting_since: Date | null
        }>(
          `SELECT id, status, last_seq, metadata, waiting_since
           FROM conversation
           WHERE org_id = $1
             AND channel = 'slack'
             AND status IN ('open', 'pending', 'snoozed')
             AND coalesce((metadata->'slack'->>'humanHandled')::boolean, true) = true
             AND metadata->'slack'->>'teamId' = $2
             AND metadata->'slack'->>'channelId' = $3
             AND metadata->'slack'->>'lastTopLevelUserId' = $4
             AND last_message_at >= $5::timestamptz
           ORDER BY last_message_at DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
          [conn.orgId, conn.externalAccountId, ev.channel, ev.user, cutoffIso],
        )
        if (burstConv) targetConv = burstConv
      }
    }

    // 3. Thread reply by internal colleague when thread was never tracked in Inbox -> ignore
    if (!targetConv && isInternalColleague) {
      await client.query('COMMIT')
      return { handled: false, reason: 'internal_colleague_untracked_thread' }
    }

    // 4. Thread reply on an untracked thread in @FeedLog-only channel -> require @FeedLog mention
    if (!targetConv && binding.triggerMode === 'mention' && !mentionsBot) {
      await client.query('COMMIT')
      return { handled: false, reason: 'mention_required' }
    }

    const preview = truncateText(cleanText, 140)
    const content = { parts: [{ type: 'text' as const, text: cleanText }] }

    if (targetConv) {
      // If merged from a new top-level message (B into A), register B's thread_ts -> conversation mapping
      if (!exactConv) {
        await client.query(
          `INSERT INTO conversation_external_thread (id, org_id, channel, external_thread_key, conversation_id)
           VALUES ($1, $2, 'slack', $3, $4)
           ON CONFLICT (org_id, channel, external_thread_key) DO NOTHING`,
          [uuidv7(), conn.orgId, threadKey, targetConv.id],
        )
      }

      const prevMeta = (targetConv.metadata ?? {}) as ConversationMetadata
      const prevHumanHandled = Boolean(prevMeta.slack?.humanHandled)
        || ['open', 'pending', 'snoozed'].includes(targetConv.status)

      let nextSeq = Number(targetConv.last_seq)
      let nextStatus = targetConv.status
      let clearDue = false
      let setWaitingSince = false
      let nextHumanHandled = prevHumanHandled
      let triggerAiForFollowup = false

      if (isInternalColleague) {
        // Internal colleague replying in an active AI thread in Slack Connect permanently takes over from AI
        if (targetConv.status === 'ai_handling') {
          await cancelRun(client, targetConv.id)
          nextSeq += 1
          const { rows: [takeoverItem] } = await client.query<{ created_at: Date }>(
            `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content, created_at)
             VALUES ($1, $2, $3, 'system', $4, $5::jsonb, clock_timestamp())
             RETURNING created_at`,
            [
              uuidv7(),
              targetConv.id,
              nextSeq,
              identity.userId,
              JSON.stringify({
                parts: [{
                  type: 'system_event',
                  kind: 'takeover',
                  reason: 'manual',
                  fromStatus: 'ai_handling',
                  toStatus: 'open',
                }],
              }),
            ],
          )
          await emitConversationEvent(client, {
            orgId: conn.orgId,
            conversationId: targetConv.id,
            kind: 'takeover',
            reason: 'manual',
            occurredAt: takeoverItem!.created_at,
          })
          nextStatus = 'open'
          clearDue = true
          nextHumanHandled = true
        }
      } else {
        const canAiHandleFollowup = wantsAi && !prevHumanHandled && (targetConv.status === 'ai_handling' || targetConv.status === 'closed')

        if (canAiHandleFollowup) {
          if (targetConv.status === 'closed') {
            nextSeq += 1
            await client.query(
              `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content, created_at)
               VALUES ($1, $2, $3, 'system', $4, $5::jsonb, clock_timestamp())`,
              [
                uuidv7(),
                targetConv.id,
                nextSeq,
                identity.userId,
                JSON.stringify({
                  parts: [{
                    type: 'system_event',
                    kind: 'reopened',
                    reason: 'customer_message',
                    fromStatus: 'closed',
                    toStatus: 'ai_handling',
                  }],
                }),
              ],
            )
          }
          await cancelRun(client, targetConv.id)
          nextStatus = 'ai_handling'
          clearDue = true
          nextHumanHandled = false
          triggerAiForFollowup = true
        } else if (targetConv.status === 'ai_handling' && !mentionsBot) {
          // Option A: unmentioned discussion inside an active AI thread syncs silently as context without triggering AI or interrupting ai_handling
          nextStatus = 'ai_handling'
        } else {
          // Human Inbox handling (either already humanHandled, or aiReplyEnabled is OFF, or closed non-AI reopen)
          if (targetConv.status === 'closed') {
            nextSeq += 1
            await client.query(
              `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content, created_at)
               VALUES ($1, $2, $3, 'system', $4, $5::jsonb, clock_timestamp())`,
              [
                uuidv7(),
                targetConv.id,
                nextSeq,
                identity.userId,
                JSON.stringify({
                  parts: [{
                    type: 'system_event',
                    kind: 'reopened',
                    reason: 'customer_message',
                    fromStatus: 'closed',
                    toStatus: 'open',
                  }],
                }),
              ],
            )
            nextStatus = 'open'
            clearDue = true
            setWaitingSince = true
            nextHumanHandled = true
          } else if (targetConv.status === 'ai_handling' || targetConv.status === 'pending' || targetConv.status === 'snoozed') {
            if (targetConv.status === 'ai_handling') {
              await cancelRun(client, targetConv.id)
            }
            nextStatus = 'open'
            clearDue = true
            setWaitingSince = true
            nextHumanHandled = true
          }
        }
      }

      const authorType = isInternalColleague ? 'staff' : 'customer'

      nextSeq += 1
      const msgItemId = uuidv7()
      await client.query(
        `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content, external_message_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, clock_timestamp())`,
        [msgItemId, targetConv.id, nextSeq, authorType, identity.userId, JSON.stringify(content), externalMsgId],
      )

      // Follow the external customer's latest active thread for Inbox replies; internal colleague replies do not override it
      const resolvedThreadTs = isInternalColleague
        ? (prevMeta.slack?.threadTs || slackThreadTs)
        : slackThreadTs
      const nextMeta: ConversationMetadata = {
        ...prevMeta,
        slack: {
          connectionId: conn.id,
          teamId: conn.externalAccountId,
          teamName: conn.externalAccountName,
          channelId: ev.channel,
          channelName: `#${binding.externalChannelName}`,
          threadTs: resolvedThreadTs,
          isExtShared: isSlackConnect,
          lastTopLevelUserId: !ev.thread_ts ? ev.user : prevMeta.slack?.lastTopLevelUserId,
          humanHandled: nextHumanHandled,
        },
      }

      await client.query(
        `UPDATE conversation
         SET last_seq = $2,
             status = $3,
             state_due_at = CASE WHEN $4::boolean THEN NULL ELSE state_due_at END,
             waiting_since = CASE WHEN $5::boolean THEN coalesce(waiting_since, clock_timestamp()) ELSE waiting_since END,
             last_message_at = clock_timestamp(),
             staff_activity_at = clock_timestamp(),
             preview_text = $6,
             unread = true,
             metadata = $7::jsonb
         WHERE id = $1`,
        [
          targetConv.id,
          nextSeq,
          nextStatus,
          clearDue,
          setWaitingSince,
          preview,
          JSON.stringify(nextMeta),
        ],
      )

      if (clearDue) {
        await syncConversationTask(client, targetConv.id)
      }

      if (triggerAiForFollowup) {
        const runId = uuidv7()
        const deadline = new Date(Date.now() + SLACK_AI_DEADLINE_MS)
        await client.query(
          `INSERT INTO agent_run (id, conversation_id, trigger_item_id, idempotency_key, deadline_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [runId, targetConv.id, msgItemId, externalMsgId, deadline],
        )
        await syncRunTask(client, runId, options.requestOrigin)
        pendingAiRun = {
          conversationId: targetConv.id,
          runId,
          triggerItemId: msgItemId,
          triggerSeq: nextSeq,
          threadTs: resolvedThreadTs,
          isNew: false,
        }
      }

      await client.query('COMMIT')
      finalResult = { handled: true, reason: triggerAiForFollowup ? 'ai_replied' : 'appended', conversationId: targetConv.id }
    } else {
      // 5. Create brand-new Slack conversation (`ai_handling` if Option A @FeedLog triggers AI, else human `open`)
      const convId = uuidv7()
      const msgItemId = uuidv7()
      const startInAi = wantsAi
      const title = truncateText(cleanText, 80) || `Slack · #${binding.externalChannelName}`
      const metadata: ConversationMetadata = {
        slack: {
          connectionId: conn.id,
          teamId: conn.externalAccountId,
          teamName: conn.externalAccountName,
          channelId: ev.channel,
          channelName: `#${binding.externalChannelName}`,
          threadTs: slackThreadTs,
          isExtShared: isSlackConnect,
          lastTopLevelUserId: !ev.thread_ts ? ev.user : undefined,
          humanHandled: !startInAi,
        },
      }

      await client.query(
        `INSERT INTO conversation (
           id, org_id, user_id, channel, status, priority,
           title, preview_text, metadata, last_message_at, staff_activity_at,
           waiting_since, unread, customer_read_seq, last_seq, created_at
         ) VALUES (
           $1, $2, $3, 'slack', $4, 0,
           $5, $6, $7::jsonb, clock_timestamp(), clock_timestamp(),
           CASE WHEN $8::boolean THEN NULL ELSE clock_timestamp() END, true, 0, 1, clock_timestamp()
         )`,
        [convId, conn.orgId, identity.userId, startInAi ? 'ai_handling' : 'open', title, preview, JSON.stringify(metadata), startInAi],
      )

      await client.query(
        `INSERT INTO conversation_external_thread (id, org_id, channel, external_thread_key, conversation_id)
         VALUES ($1, $2, 'slack', $3, $4)
         ON CONFLICT (org_id, channel, external_thread_key) DO NOTHING`,
        [uuidv7(), conn.orgId, threadKey, convId],
      )

      await client.query(
        `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content, external_message_id, created_at)
         VALUES ($1, $2, 1, 'customer', $3, $4::jsonb, $5, clock_timestamp())`,
        [msgItemId, convId, identity.userId, JSON.stringify(content), externalMsgId],
      )

      if (startInAi) {
        const runId = uuidv7()
        const deadline = new Date(Date.now() + SLACK_AI_DEADLINE_MS)
        await client.query(
          `INSERT INTO agent_run (id, conversation_id, trigger_item_id, idempotency_key, deadline_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [runId, convId, msgItemId, externalMsgId, deadline],
        )
        await syncRunTask(client, runId, options.requestOrigin)
        pendingAiRun = {
          conversationId: convId,
          runId,
          triggerItemId: msgItemId,
          triggerSeq: 1,
          threadTs: slackThreadTs,
          isNew: true,
        }
      }

      await client.query('COMMIT')
      finalResult = { handled: true, reason: startInAi ? 'ai_created' : 'created', conversationId: convId }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  if (pendingAiRun) {
    await runSlackAiReply({
      runtime: options.runtime ?? { pool },
      conn,
      botToken,
      conversationId: pendingAiRun.conversationId,
      runId: pendingAiRun.runId,
      triggerItemId: pendingAiRun.triggerItemId,
      triggerSeq: pendingAiRun.triggerSeq,
      customerUserId: identity.userId,
      channelId: ev.channel,
      threadTs: pendingAiRun.threadTs,
      messageTs: ev.ts,
      questionText: question,
      requestOrigin: options.requestOrigin,
    }, options.aiOptions)
  }

  return finalResult!
}
