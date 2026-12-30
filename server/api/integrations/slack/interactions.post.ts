import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { getRequestURL } from 'h3'
import { uuidv7 } from 'uuidv7'
import {
  board,
  integrationConnection,
  normalizeSlackSettings,
  organization,
  post,
  postExternalLink,
  postSubscription,
  vote,
} from '../../../db/schemas'
import { decryptCredentials } from '../../../lib/integrations/crypto'
import { slackApi, verifySlackSignature } from '../../../lib/integrations/slack-client'
import { resolveSlackUser } from '../../../lib/integrations/slack-identity'
import { createPostRecord } from '../../../utils/post-create'
import { normalizeFeedbackVisibility } from '../../../utils/feedback-visibility'
import { buildPostLink } from '../../../utils/post-link-builder'

interface SlackBoardOption {
  id: string
  name: string
}

function distillQuickTitle(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const first = clean.split(/(?<=[.!?。！？\n])\s+/)[0]?.trim() || clean
  return first.length > 72 ? `${first.slice(0, 71).trim()}…` : first
}

function buildFeedbackModalView(opts: {
  connectionId: string
  orgId: string
  boards: SlackBoardOption[]
  defaultBoardId: string | null
  initialTitle: string
  initialDesc: string
  channelId: string
  channelName: string
  threadTs: string
  messageTs: string
  authorSlackUserId: string
}) {
  const boardOptions = opts.boards.map(b => ({
    text: { type: 'plain_text', text: b.name.slice(0, 75) },
    value: b.id,
  }))
  const initialBoard = boardOptions.find(o => o.value === opts.defaultBoardId) ?? boardOptions[0]

  const blocks: Record<string, unknown>[] = []
  if (boardOptions.length > 0) {
    blocks.push({
      type: 'input',
      block_id: 'board_block',
      label: { type: 'plain_text', text: 'Board' },
      element: {
        type: 'static_select',
        action_id: 'board_select',
        ...(initialBoard ? { initial_option: initialBoard } : {}),
        options: boardOptions.slice(0, 100),
      },
    })
  }
  blocks.push(
    {
      type: 'input',
      block_id: 'title_block',
      label: { type: 'plain_text', text: 'Title' },
      element: {
        type: 'plain_text_input',
        action_id: 'title_input',
        max_length: 200,
        ...(opts.initialTitle ? { initial_value: opts.initialTitle } : {}),
        placeholder: { type: 'plain_text', text: 'Short summary of the request or bug' },
      },
    },
    {
      type: 'input',
      block_id: 'desc_block',
      optional: true,
      label: { type: 'plain_text', text: 'Description' },
      element: {
        type: 'plain_text_input',
        action_id: 'desc_input',
        multiline: true,
        ...(opts.initialDesc ? { initial_value: opts.initialDesc.slice(0, 3000) } : {}),
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: 'Linked to this Slack thread — status updates will be posted back automatically.',
        },
      ],
    },
  )

  return {
    type: 'modal',
    callback_id: 'feedlog_create_feedback',
    private_metadata: JSON.stringify({
      connectionId: opts.connectionId,
      orgId: opts.orgId,
      channelId: opts.channelId,
      channelName: opts.channelName,
      threadTs: opts.threadTs,
      messageTs: opts.messageTs,
      authorSlackUserId: opts.authorSlackUserId,
    }),
    title: { type: 'plain_text', text: 'Send to FeedLog' },
    submit: { type: 'plain_text', text: 'Create Feedback' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks,
  }
}

export default defineEventHandler(async (event) => {
  const rawBody = (await readRawBody(event, 'utf8')) || ''
  const tsHeader = getHeader(event, 'x-slack-request-timestamp')
  const sigHeader = getHeader(event, 'x-slack-signature')

  if (!verifySlackSignature(rawBody, tsHeader, sigHeader)) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Slack signature' })
  }

  const db = useDB()
  const params = new URLSearchParams(rawBody)

  async function loadConnectionByTeam(teamId?: string | null) {
    if (!teamId) return null
    const [conn] = await db
      .select()
      .from(integrationConnection)
      .where(and(
        eq(integrationConnection.provider, 'slack'),
        eq(integrationConnection.externalAccountId, teamId),
        inArray(integrationConnection.status, ['active', 'error']),
      ))
      .limit(1)
    if (!conn) return null
    let botToken = ''
    try {
      botToken = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted).botToken || ''
    } catch {
      return null
    }
    if (!botToken) return null
    return { conn, botToken, settings: normalizeSlackSettings(conn.settings) }
  }

  // 1. Slash command: /feedlog
  if (params.get('command') === '/feedlog') {
    const found = await loadConnectionByTeam(params.get('team_id'))
    if (!found) {
      return { response_type: 'ephemeral', text: 'FeedLog is not connected to this Slack workspace yet.' }
    }
    if (!found.settings.fbShortcutEnabled) {
      return { response_type: 'ephemeral', text: 'Creating feedback from Slack is currently disabled in FeedLog settings.' }
    }

    const triggerId = params.get('trigger_id') || ''
    if (!triggerId) return { response_type: 'ephemeral', text: 'Unable to open modal (missing trigger_id).' }

    const orgBoards = await db
      .select({ id: board.id, name: board.name })
      .from(board)
      .where(eq(board.orgId, found.conn.orgId))
      .orderBy(asc(board.position), asc(board.createdAt))

    await slackApi('views.open', found.botToken, {
      trigger_id: triggerId,
      view: buildFeedbackModalView({
        connectionId: found.conn.id,
        orgId: found.conn.orgId,
        boards: orgBoards,
        defaultBoardId: found.settings.fbDefaultBoardId,
        initialTitle: distillQuickTitle(params.get('text') || ''),
        initialDesc: '',
        channelId: params.get('channel_id') || '',
        channelName: params.get('channel_name') || '',
        threadTs: '',
        messageTs: '',
        authorSlackUserId: params.get('user_id') || '',
      }),
    })
    return ''
  }

  // 2. Interactivity payloads (message_action / view_submission)
  const payloadRaw = params.get('payload')
  if (!payloadRaw) return { ok: true }

  const payload = JSON.parse(payloadRaw) as {
    type?: string
    team?: { id?: string }
    trigger_id?: string
    user?: { id?: string; username?: string; name?: string }
    channel?: { id?: string; name?: string }
    message?: { text?: string; ts?: string; thread_ts?: string; user?: string }
    view?: {
      callback_id?: string
      private_metadata?: string
      state?: {
        values?: Record<string, Record<string, { value?: string; selected_option?: { value?: string } }>>
      }
    }
  }

  const found = await loadConnectionByTeam(payload.team?.id)
  if (!found) return { ok: true }

  if (payload.type === 'message_action' && payload.trigger_id) {
    if (!found.settings.fbShortcutEnabled) return ''

    const orgBoards = await db
      .select({ id: board.id, name: board.name })
      .from(board)
      .where(eq(board.orgId, found.conn.orgId))
      .orderBy(asc(board.position), asc(board.createdAt))

    const msgText = (payload.message?.text || '').trim()
    await slackApi('views.open', found.botToken, {
      trigger_id: payload.trigger_id,
      view: buildFeedbackModalView({
        connectionId: found.conn.id,
        orgId: found.conn.orgId,
        boards: orgBoards,
        defaultBoardId: found.settings.fbDefaultBoardId,
        initialTitle: distillQuickTitle(msgText),
        initialDesc: msgText,
        channelId: payload.channel?.id || '',
        channelName: payload.channel?.name || '',
        threadTs: payload.message?.thread_ts || payload.message?.ts || '',
        messageTs: payload.message?.ts || '',
        authorSlackUserId: payload.message?.user || payload.user?.id || '',
      }),
    })
    return ''
  }

  if (payload.type === 'view_submission' && payload.view?.callback_id === 'feedlog_create_feedback') {
    const vals = payload.view.state?.values || {}
    const title = vals.title_block?.title_input?.value?.trim() || ''
    const boardId = vals.board_block?.board_select?.selected_option?.value || found.settings.fbDefaultBoardId || null
    const content = vals.desc_block?.desc_input?.value?.trim() || title

    if (!title) {
      return {
        response_action: 'errors',
        errors: { title_block: 'Title is required' },
      }
    }

    const meta = JSON.parse(payload.view.private_metadata || '{}') as {
      connectionId?: string
      orgId?: string
      channelId?: string
      channelName?: string
      threadTs?: string
      messageTs?: string
      authorSlackUserId?: string
    }

    const requestOrigin = getRequestURL(event).origin
    const work = (async () => {
      const targetSlackUserId = meta.authorSlackUserId || payload.user?.id || 'unknown'
      const authorIdentity = await resolveSlackUser(db, {
        orgId: found.conn.orgId,
        botToken: found.botToken,
        workspaceTeamId: found.conn.externalAccountId,
        slackUserId: targetSlackUserId,
        fallbackName: payload.user?.name || payload.user?.username,
      })

      const linkId = meta.channelId ? uuidv7() : null
      const initialThreadId = meta.threadTs || meta.messageTs || ''

      const created = await db.transaction(async (tx) => {
        let targetBoard: { defaultVisibility: string } | undefined
        if (boardId) {
          const [b] = await tx
            .select({ defaultVisibility: board.defaultVisibility })
            .from(board)
            .where(and(eq(board.id, boardId), eq(board.orgId, found.conn.orgId)))
            .limit(1)
          targetBoard = b
        }
        const visibility = normalizeFeedbackVisibility(targetBoard?.defaultVisibility)

        const postRow = await createPostRecord({
          orgId: found.conn.orgId,
          authorId: authorIdentity.userId,
          boardId,
          visibility,
          title: title.slice(0, 200),
          content,
          subscribeAuthor: true,
        }, tx)

        const insertedVote = visibility === 'private'
          ? []
          : await tx
              .insert(vote)
              .values({ postId: postRow.id, userId: authorIdentity.userId })
              .onConflictDoNothing()
              .returning({ postId: vote.postId })

        if (insertedVote.length > 0) {
          await tx
            .update(post)
            .set({ voteCount: sql`${post.voteCount} + 1` })
            .where(eq(post.id, postRow.id))
        }

        await tx
          .insert(postSubscription)
          .values({ postId: postRow.id, userId: authorIdentity.userId })
          .onConflictDoNothing()

        if (meta.channelId && linkId) {
          await tx
            .insert(postExternalLink)
            .values({
              id: linkId,
              orgId: found.conn.orgId,
              postId: postRow.id,
              connectionId: found.conn.id,
              provider: 'slack',
              externalTenantId: found.conn.externalAccountId,
              externalChannelId: meta.channelId,
              externalThreadId: initialThreadId,
              externalMessageId: meta.messageTs ? `${meta.channelId}:${meta.messageTs}` : null,
              requesterUserId: authorIdentity.userId,
              createdByUserId: authorIdentity.userId,
            })
            .onConflictDoNothing()
        }

        return postRow
      })

      publishDomainEvent(event, createDomainEvent({
        name: 'feedback.created',
        orgId: found.conn.orgId,
        userId: authorIdentity.userId,
        data: { feedbackId: created.id, boardId: created.boardId, source: 'portal', messageId: null },
      }))

      // Post lightweight confirmation back into the Slack channel / thread.
      // For `/feedlog` (which has no original message ts), bind the confirmation message's `ts`
      // as `external_thread_id` so subsequent status updates loop back inside that receipt thread.
      if (meta.channelId) {
        const [org] = await db
          .select({ slug: organization.slug })
          .from(organization)
          .where(eq(organization.id, found.conn.orgId))
          .limit(1)
        const postUrl = org?.slug ? buildPostLink(org.slug, `/p/${created.slug}`, requestOrigin) : ''
        const linkPart = postUrl ? `<${postUrl}|*${created.title}*>` : `*${created.title}*`
        const receiptRes = await slackApi<{ ts?: string }>('chat.postMessage', found.botToken, {
          channel: meta.channelId,
          ...(meta.threadTs ? { thread_ts: meta.threadTs } : {}),
          text: `Saved to FeedLog: ${linkPart}${found.settings.fbDoneLoopEnabled ? ' — we will post status updates in this thread.' : ''}`,
        })

        if (!receiptRes.ok) {
          console.warn('[slack] feedback receipt chat.postMessage failed', {
            connectionId: found.conn.id,
            channel: meta.channelId,
            error: receiptRes.error,
          })
        } else if (!initialThreadId && linkId && receiptRes.ts) {
          await db
            .update(postExternalLink)
            .set({ externalThreadId: receiptRes.ts })
            .where(eq(postExternalLink.id, linkId))
            .catch(() => {})
        }
      }
    })().catch((err) => {
      console.error('[slack] view_submission processing failed', err)
    })

    if (typeof event.waitUntil === 'function') {
      event.waitUntil(work)
    } else {
      await work
    }

    return { response_action: 'clear' }
  }

  return { ok: true }
})
