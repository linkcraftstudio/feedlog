import { queueInboxEvent } from './events'
import { hasHumanSupport, scheduleHandoffEmail } from './handoff-email'
import { syncConversationTask, syncRunTask, scheduleReplyEmail, replyCloseDelayMs } from './tasks'
import { createHash } from 'node:crypto'
import { emitConversationEvent } from '../../utils/conversation-events'
import { uuidv7 } from 'uuidv7'
import type { Pool, PoolClient } from 'pg'
import { agentError, appendItem, transaction, type AgentRuntime } from '../agent/runtime'
import type { Content, FeedbackPart } from '../../../shared/agent/content'
import type { BatchActionInput, StaffCommand, noteInput } from '../../../shared/inbox/schemas'
import type { z } from 'zod'
import { handoffCustomerNotice, isSystemHandoffReason, type HandoffRule, type HandoffReason, type InboxStatus, type SystemEventPart } from '../../../shared/inbox/state'
import type { ConversationMetadata } from '../../db/schemas/widget'

export type InboxRuntime = Pick<AgentRuntime, 'pool'> & Partial<Pick<AgentRuntime, 'publishInboxEvent'>>

export const takeoverPendingSql = `(c.status='ai_handling' AND EXISTS(
  SELECT 1 FROM agent_run r JOIN conversation_item trigger ON trigger.id=r.trigger_item_id
  JOIN conversation_item i ON i.conversation_id=r.conversation_id AND i.seq>trigger.seq
  WHERE r.conversation_id=c.id AND r.status='running' AND i.author_type='system'
    AND i.content->'parts' @> jsonb_build_array(jsonb_build_object('type','system_event','kind','takeover_requested','runId',r.id::text))
))`

export interface ConversationRow {
  id: string
  org_id: string
  user_id: string
  channel?: string | null
  status: InboxStatus
  takeover_pending?: boolean
  priority: number
  state_due_at: Date | null
  assignee_user_id: string | null
  assignee_name?: string | null
  assignee_image?: string | null
  last_seq: string | number
  title: string | null
  last_message_at: Date
  staff_activity_at: Date | null
  waiting_since: Date | null
  preview_text: string | null
  metadata?: ConversationMetadata | null
  created_at: Date
  unread: boolean
  has_unread_mention?: boolean
}

export interface ActiveInboxMember {
  id: string
  name: string | null
  image: string | null
  role: 'owner' | 'manager' | 'contributor'
  canModerate: boolean
}

function parseInboxRole(raw: string): 'owner' | 'manager' | 'contributor' | null {
  const roles = raw.split(',').map((part) => part.trim())
  if (roles.includes('owner')) return 'owner'
  if (roles.includes('manager')) return 'manager'
  if (roles.includes('contributor')) return 'contributor'
  return null
}

export async function lookupActiveInboxMember(
  client: PoolClient,
  orgId: string,
  userId: string,
): Promise<ActiveInboxMember | null> {
  const {
    rows: [row],
  } = await client.query<{ id: string; name: string | null; image: string | null; role: string }>(
    `SELECT u.id, u.name, u.image, m.role
     FROM member m
     JOIN "user" u ON u.id = m.user_id
     WHERE m.organization_id = $1 AND m.user_id = $2
       AND m.suspended_at IS NULL
       AND coalesce(u.is_anonymous, false) = false
       AND coalesce(u.banned, false) = false`,
    [orgId, userId],
  )
  if (!row) return null
  const role = parseInboxRole(row.role)
  if (!role) return null
  return {
    id: row.id,
    name: row.name,
    image: row.image,
    role,
    canModerate: role === 'owner' || role === 'manager',
  }
}

export async function lookupUserAssignee(client: PoolClient, userId: string | null) {
  if (!userId) return null
  const {
    rows: [row],
  } = await client.query<{ id: string; name: string | null; image: string | null }>(
    'SELECT id, name, image FROM "user" WHERE id = $1',
    [userId],
  )
  return row ?? { id: userId, name: null, image: null }
}

async function hydrateConversationRow(client: PoolClient, row: ConversationRow): Promise<ConversationRow> {
  if (!row.assignee_user_id) return { ...row, assignee_name: null, assignee_image: null }
  const assignee = await lookupUserAssignee(client, row.assignee_user_id)
  return {
    ...row,
    assignee_name: assignee?.name ?? null,
    assignee_image: assignee?.image ?? null,
  }
}

export function conversationResult(row: ConversationRow) {
  const slackMeta = row.metadata?.slack
  return {
    id: row.id,
    channel: row.channel ?? 'widget',
    slackChannelName: slackMeta?.channelName ?? null,
    slackWorkspaceName: slackMeta?.teamName ?? null,
    title: row.title,
    status: row.status,
    takeoverPending: row.takeover_pending ?? false,
    priority: row.priority ? ('high' as const) : ('normal' as const),
    stateDueAt: row.state_due_at,
    lastSeq: Number(row.last_seq),
    lastMessageAt: row.last_message_at,
    staffActivityAt: row.staff_activity_at ?? row.last_message_at,
    waitingSince: row.waiting_since ?? null,
    previewText: row.preview_text,
    assignee: row.assignee_user_id
      ? {
          id: row.assignee_user_id,
          name: row.assignee_name ?? null,
          image: row.assignee_image ?? null,
        }
      : null,
    ...(row.has_unread_mention !== undefined ? { hasUnreadMention: row.has_unread_mention } : {}),
  }
}

export async function lockInbox(client: PoolClient, id: string, orgId: string) {
  const {
    rows: [row],
  } = await client.query<ConversationRow>(
    `SELECT c.*, ${takeoverPendingSql} AS takeover_pending
     FROM conversation c
     WHERE c.id=$1 AND c.org_id=$2 AND c.last_seq>0
     FOR UPDATE`,
    [id, orgId],
  )
  if (!row) agentError(404, 'conversation_not_found', 'Conversation not found')
  return row
}

export async function cancelRun(client: PoolClient, id: string, syncTasks = true) {
  const { rows } = await client.query(
    "UPDATE agent_run SET status='cancelled',finished_at=clock_timestamp(),error=NULL WHERE conversation_id=$1 AND status='running' RETURNING id",
    [id],
  )
  if (syncTasks) for (const run of rows) await syncRunTask(client, run.id)
  return rows
}

export async function eventItem(
  client: PoolClient,
  conversationId: string,
  part: Omit<SystemEventPart, 'type'>,
  options: { id?: string; userId?: string; requestHash?: string } = {},
) {
  return appendItem(client, {
    id: options.id ?? uuidv7(),
    conversationId,
    author: 'system',
    content: { parts: [{ type: 'system_event', ...part }] },
    ...options,
  })
}

// The caller owns the conversation lock and has already ended this run.
export async function completeTakeoverLocked(client: PoolClient, row: ConversationRow, runId: string) {
  if (row.status !== 'ai_handling') return null
  const {
    rows: [request],
  } = await client.query(
    `SELECT i.id,i.author_user_id FROM agent_run r
     JOIN conversation_item trigger ON trigger.id=r.trigger_item_id
     JOIN conversation_item i ON i.conversation_id=r.conversation_id AND i.seq>trigger.seq
     WHERE r.id=$2 AND r.conversation_id=$1 AND r.status IN ('completed','failed') AND i.author_type='system'
       AND i.content->'parts' @> jsonb_build_array(jsonb_build_object('type','system_event','kind','takeover_requested','runId',r.id::text))
       AND NOT EXISTS(SELECT 1 FROM agent_run newer WHERE newer.conversation_id=$1 AND (newer.started_at,newer.id)>(r.started_at,r.id))
     ORDER BY i.seq LIMIT 1`,
    [row.id, runId],
  )
  if (!request) return null
  const activeRequester = request.author_user_id
    ? await lookupActiveInboxMember(client, row.org_id, request.author_user_id)
    : null
  const nextAssigneeId = activeRequester?.id ?? null
  await client.query(
    `UPDATE conversation
     SET status='open', state_due_at=NULL, assignee_user_id=$2,
         waiting_since=clock_timestamp(), staff_activity_at=clock_timestamp(),
         metadata=CASE WHEN channel='slack' AND metadata ? 'slack'
           THEN jsonb_set(metadata, '{slack,humanHandled}', 'true'::jsonb, true)
           ELSE metadata END
     WHERE id=$1`,
    [row.id, nextAssigneeId],
  )
  const item = await eventItem(
    client,
    row.id,
    {
      kind: 'takeover',
      reason: 'manual',
      fromStatus: 'ai_handling',
      toStatus: 'open',
      runId,
      ...(nextAssigneeId
        ? { toAssigneeId: nextAssigneeId, toAssigneeName: activeRequester?.name ?? null }
        : {}),
    },
    { id: `takeover:${request.id}`, userId: request.author_user_id },
  )
  await emitConversationEvent(client, {
    orgId: row.org_id,
    conversationId: row.id,
    kind: 'takeover',
    reason: 'manual',
    occurredAt: item.created_at,
  })
  await syncConversationTask(client, row.id)
  return { id: item.id as string, seq: Number(item.seq) }
}

export async function handoffLocked(
  client: PoolClient,
  row: ConversationRow,
  runId: string,
  reason: HandoffReason,
  allowExpired = false,
  rule?: HandoffRule,
  feedbackResults: FeedbackPart[] = [],
  requestOrigin?: string,
  customerNotice?: string,
  detail?: string,
) {
  const noticeText = customerNotice === undefined ? undefined : handoffCustomerNotice.parse(customerNotice)
  const id = `handoff:${runId}`
  const {
    rows: [existing],
  } = await client.query('SELECT * FROM conversation_item WHERE id=$1 AND conversation_id=$2', [id, row.id])
  if (existing) return existing
  if (row.status !== 'ai_handling') return null
  const { rowCount } = await client.query(
    "SELECT id FROM agent_run WHERE id=$1 AND conversation_id=$2 AND status='running' AND ($3 OR deadline_at>clock_timestamp())",
    [runId, row.id, allowExpired],
  )
  if (!rowCount) return null
  if (!(await hasHumanSupport(client, row.org_id))) {
    await client.query(
      "UPDATE agent_run SET status='failed',error='support_unavailable',finished_at=clock_timestamp() WHERE id=$1 AND status='running'",
      [runId],
    )
    await syncRunTask(client, runId)
    return await completeTakeoverLocked(client, row, runId)
  }
  // Successful business actions survive cancellation, including their visible receipts.
  if (feedbackResults.length)
    await appendItem(client, {
      id: `handoff-results:${runId}`,
      conversationId: row.id,
      author: 'agent',
      content: { parts: feedbackResults },
      runId,
    })
  const cancelled = await cancelRun(client, row.id, false)
  await client.query(
    `UPDATE conversation
     SET status='open', priority=$2, state_due_at=NULL, assignee_user_id=NULL,
         waiting_since=clock_timestamp(), staff_activity_at=clock_timestamp(),
         metadata=CASE WHEN channel='slack' AND metadata ? 'slack'
           THEN jsonb_set(metadata, '{slack,humanHandled}', 'true'::jsonb, true)
           ELSE metadata END
     WHERE id=$1`,
    [row.id, ['knowledge_gap', 'support_rule'].includes(reason) ? 0 : 1],
  )
  // Task cleanup must not block human handling. Stale tasks recheck the saved state.
  await client.query('SAVEPOINT handoff_tasks')
  try {
    for (const run of cancelled) await syncRunTask(client, run.id)
    await syncConversationTask(client, row.id)
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT handoff_tasks')
    console.warn('[inbox] Deferred handoff task cleanup', { conversationId: row.id, runId })
  }
  await client.query('RELEASE SAVEPOINT handoff_tasks')
  queueInboxEvent(client, {
    name: 'inbox.handoff',
    orgId: row.org_id,
    userId: null,
    data: { conversationId: row.id, reason },
  })
  const notice = await eventItem(
    client,
    row.id,
    {
      kind: 'handoff',
      reason,
      ...(reason === 'support_rule' && rule ? { rule } : {}),
      ...(noticeText ? { customerNotice: noticeText } : {}),
      ...(detail ? { detail } : {}),
      fromStatus: row.status,
      toStatus: 'open',
    },
    { id },
  )
  if ((row.channel ?? 'widget') === 'widget' && !isSystemHandoffReason(reason) && !row.metadata?.contact?.email?.trim()) {
    const { rows: [customer] } = await client.query<{ is_anonymous: boolean | null }>(
      'SELECT is_anonymous FROM "user" WHERE id=$1',
      [row.user_id],
    )
    if (customer?.is_anonymous === true) {
      await appendItem(client, {
        id: `contact-collect:${runId}`,
        conversationId: row.id,
        author: 'system',
        content: { parts: [{ type: 'contact_collect', field: 'email' }] },
      })
    }
  }
  await emitConversationEvent(client, {
    orgId: row.org_id,
    conversationId: row.id,
    kind: 'handoff',
    reason,
    occurredAt: notice.created_at,
  })
  await scheduleHandoffEmail(client, runId, requestOrigin)
  return notice
}

export async function handoff(
  runtime: InboxRuntime,
  id: string,
  orgId: string,
  runId: string,
  reason: HandoffReason,
  allowExpired = false,
  rule?: HandoffRule,
  feedbackResults: FeedbackPart[] = [],
  requestOrigin?: string,
  customerNotice?: string,
  detail?: string,
) {
  const save = (expired: boolean) =>
    transaction(runtime, async (client) =>
      handoffLocked(
        client,
        await lockInbox(client, id, orgId),
        runId,
        reason,
        expired,
        rule,
        feedbackResults,
        requestOrigin,
        customerNotice,
        detail,
      ),
    )
  try {
    return await save(allowExpired)
  } catch {
    // A fresh transaction recovers transient write failures without involving the customer.
    // The conversation/run locks still fence closed conversations and later AI rounds.
    console.warn('[inbox] Retrying handoff with human handling fallback', { conversationId: id, runId })
    return save(true)
  }
}

export async function recoverLocked(client: PoolClient, row: ConversationRow) {
  const {
    rows: [run],
  } = await client.query(
    "SELECT id FROM agent_run WHERE conversation_id=$1 AND status='running' AND deadline_at<=clock_timestamp()",
    [row.id],
  )
  if (!run) return false
  if (row.status === 'ai_handling') {
    await client.query(
      "UPDATE agent_run SET status='failed',error='ai_timeout',finished_at=clock_timestamp() WHERE id=$1 AND status='running'",
      [run.id],
    )
    await syncRunTask(client, run.id)
    await completeTakeoverLocked(client, row, run.id)
  } else await cancelRun(client, row.id)
  return true
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`)
      .join(',')}}`
  return JSON.stringify(value)
}

const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')

async function assertExpectedSeq(client: PoolClient, row: ConversationRow, expectedLastSeq: number | undefined) {
  if (expectedLastSeq === undefined) return
  const current = Number(row.last_seq)
  if (expectedLastSeq === current) return
  if (expectedLastSeq > current)
    agentError(409, 'revision_conflict', 'Conversation changed. Review the latest messages before retrying.')
  const { rowCount } = await client.query(
    "SELECT 1 FROM conversation_item WHERE conversation_id=$1 AND seq>$2 AND author_type <> 'internal_note' LIMIT 1",
    [row.id, expectedLastSeq],
  )
  if (rowCount)
    agentError(409, 'revision_conflict', 'Conversation changed. Review the latest messages before retrying.')
}

function assertCanManage(row: ConversationRow, userId: string, canModerate: boolean) {
  if (row.assignee_user_id && row.assignee_user_id !== userId && !canModerate) {
    agentError(403, 'forbidden', 'Only the assignee or an admin can modify this conversation')
  }
}

export async function staffCommand(
  runtime: InboxRuntime,
  id: string,
  orgId: string,
  userId: string,
  input: StaffCommand,
  options?: { canModerate?: boolean },
) {
  const itemId = `cmd:${hash([id, userId, input.requestId])}`
  const { expectedLastSeq, requestId, ...payload } = input
  const fingerprint = hash(
    input.action === 'reply' ? { ...payload, notifyByEmail: input.notifyByEmail ?? false } : payload,
  )
  return transaction(runtime, async (client) => {
    const row = await lockInbox(client, id, orgId)
    const {
      rows: [previous],
    } = await client.query('SELECT * FROM conversation_item WHERE id=$1', [itemId])
    if (previous) {
      if (previous.request_hash !== fingerprint)
        agentError(409, 'idempotency_conflict', 'Request ID belongs to different content')
      const hydrated = await hydrateConversationRow(client, row)
      return { requestId, replayed: true, item: receipt(previous), conversation: conversationResult(hydrated) }
    }

    const actor = await lookupActiveInboxMember(client, orgId, userId)
    const canModerate = options?.canModerate ?? actor?.canModerate ?? false

    // Closed conversations are strictly read-only.
    if (row.status === 'closed') {
      if (input.action === 'close') agentError(409, 'no_change', 'Conversation is already closed')
      agentError(409, 'state_conflict', 'Closed conversations are read-only')
    }

    let status: InboxStatus = row.status
    let priority = row.priority
    let due: Date | null = row.state_due_at
    let assigneeUserId: string | null = row.assignee_user_id ?? null
    let waitingSince: Date | null = row.waiting_since ?? null
    let bumpStaffActivity = true
    let item

    if (input.action === 'reply') {
      if (!['open', 'pending'].includes(status))
        agentError(409, 'state_conflict', 'Restore this conversation before replying')
      if (assigneeUserId !== null && assigneeUserId !== userId) {
        const currentAssignee = await lookupUserAssignee(client, assigneeUserId)
        agentError(
          409,
          'assignee_conflict',
          currentAssignee?.name
            ? `This conversation is already assigned to ${currentAssignee.name}`
            : 'This conversation is already assigned to another teammate',
          { assignee: currentAssignee },
        )
      }
      await assertExpectedSeq(client, row, expectedLastSeq)
      if (assigneeUserId === null) {
        assigneeUserId = userId
        await eventItem(
          client,
          id,
          {
            kind: 'assigned',
            reason: 'auto_reply',
            fromStatus: row.status,
            toStatus: row.status,
            fromAssigneeId: null,
            toAssigneeId: userId,
            fromAssigneeName: null,
            toAssigneeName: actor?.name ?? null,
          },
          { id: `auto-assign:${itemId}`, userId },
        )
      }
      const {
        rows: [round],
      } = await client.query(
        `SELECT EXISTS(SELECT 1 FROM conversation_item WHERE conversation_id=$1 AND author_type='staff'
        AND seq>coalesce((SELECT max(seq) FROM conversation_item WHERE conversation_id=$1 AND author_type='system' AND content->'parts' @> '[{"type":"system_event","kind":"reopened"}]'::jsonb),0)) AS handled`,
        [id],
      )
      if (!round.handled)
        queueInboxEvent(client, { name: 'inbox.staff-replied', orgId, userId, data: { conversationId: id, itemId } })
      item = await appendItem(client, {
        id: itemId,
        conversationId: id,
        author: 'staff',
        userId,
        content: input.content as Content,
        requestHash: fingerprint,
      })
      status = 'pending'
      waitingSince = null
      due = new Date(new Date(item.created_at).getTime() + replyCloseDelayMs())
      if ((row.channel ?? 'widget') === 'widget') {
        await scheduleReplyEmail(client, id, item.id, input.notifyByEmail)
      }
    } else if (input.action === 'assign' || input.action === 'takeover_assignee') {
      if (status === 'ai_handling')
        agentError(409, 'state_conflict', 'Take over from the AI agent before assigning this conversation')

      let targetUserId: string | null
      let reason: 'manual' | 'admin_takeover' = 'manual'
      if (input.action === 'takeover_assignee') {
        if (!canModerate) agentError(403, 'forbidden', 'Only owners and managers can take over assigned conversations')
        if (!['open', 'pending'].includes(status))
          agentError(409, 'state_conflict', 'Only active conversations can be taken over')
        targetUserId = userId
        reason = 'admin_takeover'
      } else {
        targetUserId = input.assigneeUserId
        if (
          input.expectedAssigneeUserId !== undefined &&
          (assigneeUserId ?? null) !== input.expectedAssigneeUserId
        ) {
          const currentAssignee = await lookupUserAssignee(client, assigneeUserId)
          agentError(
            409,
            'assignee_conflict',
            currentAssignee?.name
              ? `This conversation is already assigned to ${currentAssignee.name}`
              : 'Conversation assignee has changed',
            { assignee: currentAssignee },
          )
        }
        if (!canModerate && targetUserId === userId && assigneeUserId !== null && assigneeUserId !== userId) {
          const currentAssignee = await lookupUserAssignee(client, assigneeUserId)
          agentError(
            409,
            'assignee_conflict',
            currentAssignee?.name
              ? `This conversation is already assigned to ${currentAssignee.name}`
              : 'This conversation is already assigned to another teammate',
            { assignee: currentAssignee },
          )
        }
        if (status === 'snoozed') {
          if (!canModerate)
            agentError(403, 'forbidden', 'Only owners and managers can reassign snoozed conversations')
          if (targetUserId === null)
            agentError(409, 'state_conflict', 'Resume a snoozed conversation before unassigning')
        } else if (!canModerate) {
          const claimingUnassigned = assigneeUserId === null && targetUserId === userId
          const unassigningSelf = assigneeUserId === userId && targetUserId === null
          if (!claimingUnassigned && !unassigningSelf) {
            agentError(403, 'forbidden', 'Only owners and managers can assign conversations to teammates')
          }
        }
      }

      if ((assigneeUserId ?? null) === targetUserId) {
        agentError(409, 'no_change', 'Assignee is unchanged')
      }

      let targetMember: ActiveInboxMember | null = null
      if (targetUserId !== null) {
        targetMember = await lookupActiveInboxMember(client, orgId, targetUserId)
        if (!targetMember) agentError(422, 'invalid_input', 'Target assignee is not an active inbox member')
      }

      const previousAssignee = await lookupUserAssignee(client, assigneeUserId)
      const part: Omit<SystemEventPart, 'type'> = targetUserId
        ? {
            kind: 'assigned',
            reason,
            fromStatus: row.status,
            toStatus: row.status,
            fromAssigneeId: assigneeUserId,
            toAssigneeId: targetUserId,
            fromAssigneeName: previousAssignee?.name ?? null,
            toAssigneeName: targetMember?.name ?? null,
          }
        : {
            kind: 'unassigned',
            reason: 'manual',
            fromStatus: row.status,
            toStatus: row.status,
            fromAssigneeId: assigneeUserId,
            fromAssigneeName: previousAssignee?.name ?? null,
          }

      assigneeUserId = targetUserId
      item = await eventItem(client, id, part, { id: itemId, userId, requestHash: fingerprint })
    } else {
      if (input.action === 'takeover' && status !== 'ai_handling') {
        if (assigneeUserId && assigneeUserId !== userId) {
          const currentAssignee = await lookupUserAssignee(client, assigneeUserId)
          agentError(
            409,
            'assignee_conflict',
            currentAssignee?.name
              ? `This conversation is already assigned to ${currentAssignee.name}`
              : 'This conversation is already assigned to another teammate',
            { assignee: currentAssignee },
          )
        }
        agentError(409, 'state_conflict', 'Only AI conversations can be taken over')
      }
      await assertExpectedSeq(client, row, expectedLastSeq)
      const part: Omit<SystemEventPart, 'type'> = {
        kind: 'closed',
        reason: 'manual',
        fromStatus: row.status,
        toStatus: status,
      }
      if (input.action === 'takeover') {
        if (status !== 'ai_handling') agentError(409, 'state_conflict', 'Only AI conversations can be taken over')
        if (row.takeover_pending) agentError(409, 'no_change', 'A takeover is already waiting for this reply')
        if ((row.channel ?? 'widget') === 'slack') {
          await cancelRun(client, id)
          status = 'open'
          part.kind = 'takeover'
          due = null
          assigneeUserId = userId
          waitingSince = new Date()
          part.toAssigneeId = userId
          part.toAssigneeName = actor?.name ?? null
        } else {
          const {
            rows: [run],
          } = await client.query("SELECT id FROM agent_run WHERE conversation_id=$1 AND status='running'", [id])
          status = run ? 'ai_handling' : 'open'
          part.kind = run ? 'takeover_requested' : 'takeover'
          if (run) {
            part.runId = run.id
            due = row.state_due_at
            bumpStaffActivity = false
          } else {
            due = null
            assigneeUserId = userId
            waitingSince = new Date()
            part.toAssigneeId = userId
            part.toAssigneeName = actor?.name ?? null
          }
        }
      } else if (input.action === 'snooze') {
        if (!['open', 'pending'].includes(status))
          agentError(409, 'state_conflict', 'This conversation cannot be snoozed')
        assertCanManage(row, userId, canModerate)
        due = new Date(input.wakeAt)
        const {
          rows: [clock],
        } = await client.query('SELECT clock_timestamp() AS now')
        const delta = due.getTime() - new Date(clock.now).getTime()
        if (delta <= 0 || delta > 35 * 86400000)
          agentError(422, 'invalid_input', 'Choose a future time within 35 days')
        if (assigneeUserId === null) {
          assigneeUserId = userId
          await eventItem(
            client,
            id,
            {
              kind: 'assigned',
              reason: 'auto_snooze',
              fromStatus: row.status,
              toStatus: row.status,
              fromAssigneeId: null,
              toAssigneeId: userId,
              fromAssigneeName: null,
              toAssigneeName: actor?.name ?? null,
            },
            { id: `auto-assign:${itemId}`, userId },
          )
        }
        status = 'snoozed'
        waitingSince = null
        part.kind = 'snoozed'
        part.dueAt = due.toISOString()
      } else if (input.action === 'resume') {
        if (status !== 'snoozed') agentError(409, 'state_conflict', 'Only snoozed conversations can be restored')
        assertCanManage(row, userId, canModerate)
        status = 'open'
        due = null
        waitingSince = new Date()
        part.kind = 'resumed'
      } else if (input.action === 'close') {
        assertCanManage(row, userId, canModerate)
        status = 'closed'
        due = null
        waitingSince = null
        await cancelRun(client, id)
        queueInboxEvent(client, {
          name: 'inbox.closed',
          orgId,
          userId,
          data: { conversationId: id, fromStatus: row.status },
        })
      } else {
        assertCanManage(row, userId, canModerate)
        priority = input.priority === 'high' ? 1 : 0
        if (priority === row.priority) agentError(409, 'no_change', 'Priority is unchanged')
        due = row.state_due_at
        bumpStaffActivity = false
        part.kind = 'priority_changed'
        part.fromPriority = row.priority ? 'high' : 'normal'
        part.toPriority = input.priority
      }
      part.toStatus = status
      item = await eventItem(client, id, part, { id: itemId, userId, requestHash: fingerprint })
      if (part.kind === 'takeover' || part.kind === 'closed')
        await emitConversationEvent(client, {
          orgId,
          conversationId: id,
          kind: part.kind,
          reason: part.reason,
          occurredAt: item.created_at,
        })
    }

    const markSlackHumanHandled = (row.channel ?? 'widget') === 'slack' && (input.action === 'takeover' || input.action === 'reply')
    const {
      rows: [updated],
    } = await client.query<ConversationRow>(
      `UPDATE conversation c
       SET status=$2, priority=$3, state_due_at=$4, assignee_user_id=$5, waiting_since=$6,
           staff_activity_at=CASE WHEN $7 THEN clock_timestamp() ELSE staff_activity_at END,
           metadata=CASE WHEN $8 AND c.metadata ? 'slack'
             THEN jsonb_set(c.metadata, '{slack,humanHandled}', 'true'::jsonb, true)
             ELSE c.metadata END
       WHERE id=$1
       RETURNING c.*, ${takeoverPendingSql} AS takeover_pending`,
      [id, status, priority, due, assigneeUserId, waitingSince, bumpStaffActivity, markSlackHumanHandled],
    )
    if (!['set_priority', 'assign', 'takeover_assignee'].includes(input.action))
      await syncConversationTask(client, id)
    const hydrated = await hydrateConversationRow(client, updated!)
    return { requestId, replayed: false, item: receipt(item), conversation: conversationResult(hydrated) }
  })
}

export async function addInternalNote(
  runtime: InboxRuntime,
  id: string,
  orgId: string,
  userId: string,
  input: z.infer<typeof noteInput>,
) {
  const itemId = `note:${hash([id, userId, input.requestId])}`
  const text = input.text.trim()
  const uniqueMentions = [...new Set(input.mentionUserIds)].filter((mentionId) => mentionId !== userId)
  const fingerprint = hash({ text, mentionUserIds: [...uniqueMentions].sort() })

  return transaction(runtime, async (client) => {
    const row = await lockInbox(client, id, orgId)
    const {
      rows: [previous],
    } = await client.query(
      `SELECT i.*, u.name AS author_name, u.image AS author_image, u.is_anonymous AS author_is_anonymous
       FROM conversation_item i
       LEFT JOIN "user" u ON u.id = i.author_user_id
       WHERE i.id = $1`,
      [itemId],
    )
    if (previous) {
      if (previous.request_hash !== fingerprint)
        agentError(409, 'idempotency_conflict', 'Request ID belongs to different content')
      const hydrated = await hydrateConversationRow(client, row)
      return {
        requestId: input.requestId,
        replayed: true,
        item: {
          id: previous.id as string,
          seq: Number(previous.seq),
          authorType: previous.author_type as 'internal_note',
          author: previous.author_user_id
            ? {
                id: previous.author_user_id as string,
                name: (previous.author_name as string | null) ?? null,
                image: (previous.author_image as string | null) ?? null,
                isAnonymous: Boolean(previous.author_is_anonymous),
              }
            : null,
          content: previous.content as Content,
          context: null,
          agentRunId: null,
          createdAt: previous.created_at,
        },
        conversation: conversationResult(hydrated),
      }
    }

    if (row.status === 'closed') {
      agentError(409, 'state_conflict', 'Closed conversations are read-only')
    }

    let mentions: { userId: string; name: string }[] = []
    if (uniqueMentions.length) {
      const { rows: validMembers } = await client.query<{ id: string; name: string | null; role: string }>(
        `SELECT u.id, u.name, m.role
         FROM member m
         JOIN "user" u ON u.id = m.user_id
         WHERE m.organization_id = $1 AND m.user_id = ANY($2::text[])
           AND m.suspended_at IS NULL
           AND coalesce(u.is_anonymous, false) = false
           AND coalesce(u.banned, false) = false`,
        [orgId, uniqueMentions],
      )
      mentions = validMembers
        .filter((member) => parseInboxRole(member.role) !== null)
        .map((member) => ({ userId: member.id, name: member.name || member.id }))
    }

    const content: Content = {
      parts: [
        {
          type: 'text',
          text,
          ...(mentions.length ? { mentions } : {}),
        },
      ],
    }

    const inserted = await appendItem(client, {
      id: itemId,
      conversationId: id,
      author: 'internal_note',
      userId,
      content,
      requestHash: fingerprint,
    })

    for (const mention of mentions) {
      await client.query(
        `INSERT INTO inbox_mention (id, org_id, conversation_id, item_id, mentioned_user_id, author_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (item_id, mentioned_user_id) DO NOTHING`,
        [uuidv7(), orgId, id, inserted.id, mention.userId, userId, inserted.created_at],
      )
    }

    const {
      rows: [updated],
    } = await client.query<ConversationRow>(
      `SELECT c.*, ${takeoverPendingSql} AS takeover_pending FROM conversation c WHERE c.id = $1`,
      [id],
    )
    const author = await lookupUserAssignee(client, userId)
    const hydrated = await hydrateConversationRow(client, updated!)

    return {
      requestId: input.requestId,
      replayed: false,
      item: {
        id: inserted.id as string,
        seq: Number(inserted.seq),
        authorType: 'internal_note' as const,
        author: {
          id: userId,
          name: author?.name ?? null,
          image: author?.image ?? null,
          isAnonymous: false,
        },
        content,
        context: null,
        agentRunId: null,
        createdAt: inserted.created_at,
      },
      conversation: conversationResult(hydrated),
    }
  })
}

export async function batchStaffCommand(
  runtime: InboxRuntime,
  orgId: string,
  userId: string,
  input: BatchActionInput,
  options?: { canModerate?: boolean },
) {
  // Sort lexicographically to guarantee a consistent lock order across concurrent batch calls.
  const sortedIds = [...new Set(input.conversationIds)].sort()

  return transaction(runtime, async (client) => {
    const actor = await lookupActiveInboxMember(client, orgId, userId)
    const canModerate = options?.canModerate ?? actor?.canModerate ?? false

    let targetMember: ActiveInboxMember | null = null
    if (input.action === 'assign' && input.assigneeUserId !== null) {
      if (!canModerate && input.assigneeUserId !== userId) {
        agentError(403, 'forbidden', 'Only owners and managers can assign conversations to teammates')
      }
      targetMember = await lookupActiveInboxMember(client, orgId, input.assigneeUserId)
      if (!targetMember) agentError(422, 'invalid_input', 'Target assignee is not an active inbox member')
    }

    let wakeDate: Date | null = null
    if (input.action === 'snooze') {
      wakeDate = new Date(input.wakeAt)
      const {
        rows: [clock],
      } = await client.query('SELECT clock_timestamp() AS now')
      const delta = wakeDate.getTime() - new Date(clock.now).getTime()
      if (delta <= 0 || delta > 35 * 86400000)
        agentError(422, 'invalid_input', 'Choose a future time within 35 days')
    }

    const updatedIds: string[] = []
    const skippedIds: string[] = []
    let allReplayed = true
    let anyReplayed = false

    for (const convId of sortedIds) {
      const {
        rows: [row],
      } = await client.query<ConversationRow>(
        `SELECT c.*, ${takeoverPendingSql} AS takeover_pending
         FROM conversation c
         WHERE c.id=$1 AND c.org_id=$2 AND c.last_seq>0
         FOR UPDATE`,
        [convId, orgId],
      )
      if (!row) {
        skippedIds.push(convId)
        continue
      }

      const itemId = `cmd:${hash([convId, userId, input.requestId])}`
      const payload =
        input.action === 'assign'
          ? { action: 'assign', assigneeUserId: input.assigneeUserId }
          : input.action === 'snooze'
            ? { action: 'snooze', wakeAt: input.wakeAt, timeZone: input.timeZone }
            : { action: 'close' }
      const fingerprint = hash(payload)

      const {
        rows: [previous],
      } = await client.query('SELECT id, request_hash FROM conversation_item WHERE id=$1', [itemId])
      if (previous) {
        if (previous.request_hash !== fingerprint)
          agentError(409, 'idempotency_conflict', 'Request ID belongs to different content')
        updatedIds.push(convId)
        anyReplayed = true
        continue
      }

      if (row.status === 'closed') {
        skippedIds.push(convId)
        continue
      }

      const currentAssignee = row.assignee_user_id ?? null

      if (input.action === 'assign') {
        if (row.status === 'ai_handling' || currentAssignee === input.assigneeUserId) {
          skippedIds.push(convId)
          continue
        }
        if (row.status === 'snoozed') {
          if (!canModerate || input.assigneeUserId === null) {
            skippedIds.push(convId)
            continue
          }
        } else if (!canModerate) {
          const claiming = currentAssignee === null && input.assigneeUserId === userId
          const unassigningSelf = currentAssignee === userId && input.assigneeUserId === null
          if (!claiming && !unassigningSelf) {
            skippedIds.push(convId)
            continue
          }
        }
        const prevUser = await lookupUserAssignee(client, currentAssignee)
        const part: Omit<SystemEventPart, 'type'> = input.assigneeUserId
          ? {
              kind: 'assigned',
              reason: 'manual',
              fromStatus: row.status,
              toStatus: row.status,
              fromAssigneeId: currentAssignee,
              toAssigneeId: input.assigneeUserId,
              fromAssigneeName: prevUser?.name ?? null,
              toAssigneeName: targetMember?.name ?? null,
            }
          : {
              kind: 'unassigned',
              reason: 'manual',
              fromStatus: row.status,
              toStatus: row.status,
              fromAssigneeId: currentAssignee,
              fromAssigneeName: prevUser?.name ?? null,
            }
        await eventItem(client, convId, part, { id: itemId, userId, requestHash: fingerprint })
        await client.query(
          'UPDATE conversation SET assignee_user_id=$2, staff_activity_at=clock_timestamp() WHERE id=$1',
          [convId, input.assigneeUserId],
        )
        allReplayed = false
        updatedIds.push(convId)
      } else if (input.action === 'snooze') {
        if (!['open', 'pending'].includes(row.status)) {
          skippedIds.push(convId)
          continue
        }
        if (currentAssignee && currentAssignee !== userId && !canModerate) {
          skippedIds.push(convId)
          continue
        }
        let nextAssignee = currentAssignee
        if (nextAssignee === null) {
          nextAssignee = userId
          await eventItem(
            client,
            convId,
            {
              kind: 'assigned',
              reason: 'auto_snooze',
              fromStatus: row.status,
              toStatus: row.status,
              fromAssigneeId: null,
              toAssigneeId: userId,
              fromAssigneeName: null,
              toAssigneeName: actor?.name ?? null,
            },
            { id: `auto-assign:${itemId}`, userId },
          )
        }
        await eventItem(
          client,
          convId,
          {
            kind: 'snoozed',
            reason: 'manual',
            fromStatus: row.status,
            toStatus: 'snoozed',
            dueAt: wakeDate!.toISOString(),
          },
          { id: itemId, userId, requestHash: fingerprint },
        )
        await client.query(
          `UPDATE conversation
           SET status='snoozed', state_due_at=$2, assignee_user_id=$3, waiting_since=NULL, staff_activity_at=clock_timestamp()
           WHERE id=$1`,
          [convId, wakeDate, nextAssignee],
        )
        await syncConversationTask(client, convId)
        allReplayed = false
        updatedIds.push(convId)
      } else {
        if (currentAssignee && currentAssignee !== userId && !canModerate) {
          skippedIds.push(convId)
          continue
        }
        await cancelRun(client, convId)
        queueInboxEvent(client, {
          name: 'inbox.closed',
          orgId,
          userId,
          data: { conversationId: convId, fromStatus: row.status },
        })
        const closedItem = await eventItem(
          client,
          convId,
          {
            kind: 'closed',
            reason: 'manual',
            fromStatus: row.status,
            toStatus: 'closed',
          },
          { id: itemId, userId, requestHash: fingerprint },
        )
        await emitConversationEvent(client, {
          orgId,
          conversationId: convId,
          kind: 'closed',
          reason: 'manual',
          occurredAt: closedItem.created_at,
        })
        await client.query(
          `UPDATE conversation
           SET status='closed', state_due_at=NULL, waiting_since=NULL, staff_activity_at=clock_timestamp()
           WHERE id=$1`,
          [convId],
        )
        await syncConversationTask(client, convId)
        allReplayed = false
        updatedIds.push(convId)
      }
    }

    return {
      requestId: input.requestId,
      replayed: anyReplayed && allReplayed,
      updatedIds,
      skippedIds,
      updatedCount: updatedIds.length,
      skippedCount: skippedIds.length,
    }
  })
}

export type MemberReleaseReason = 'member_removed' | 'member_suspended'

export async function lookupInactiveMemberReason(
  client: PoolClient,
  orgId: string,
  userId: string,
): Promise<MemberReleaseReason> {
  const {
    rows: [row],
  } = await client.query<{ suspended_at: Date | null }>(
    'SELECT suspended_at FROM member WHERE organization_id = $1 AND user_id = $2 LIMIT 1',
    [orgId, userId],
  )
  return row?.suspended_at ? 'member_suspended' : 'member_removed'
}

export async function releaseMemberInboxAssignments(
  pool: Pool,
  orgId: string,
  userId: string,
  reason: MemberReleaseReason = 'member_removed',
) {
  return transaction({ pool }, async (client) => {
    const { rows } = await client.query<ConversationRow>(
      `SELECT * FROM conversation
       WHERE org_id = $1 AND assignee_user_id = $2 AND status IN ('open', 'pending', 'snoozed')
       ORDER BY id ASC
       FOR UPDATE`,
      [orgId, userId],
    )
    if (!rows.length) return 0
    const prevUser = await lookupUserAssignee(client, userId)
    for (const row of rows) {
      if (row.status === 'snoozed') {
        await eventItem(client, row.id, {
          kind: 'resumed',
          reason,
          fromStatus: 'snoozed',
          toStatus: 'open',
        })
        await eventItem(client, row.id, {
          kind: 'unassigned',
          reason,
          fromStatus: 'open',
          toStatus: 'open',
          fromAssigneeId: userId,
          fromAssigneeName: prevUser?.name ?? null,
        })
        await client.query(
          `UPDATE conversation
           SET status='open', state_due_at=NULL, assignee_user_id=NULL,
               waiting_since=clock_timestamp(), staff_activity_at=clock_timestamp()
           WHERE id=$1`,
          [row.id],
        )
        await syncConversationTask(client, row.id)
      } else {
        await eventItem(client, row.id, {
          kind: 'unassigned',
          reason,
          fromStatus: row.status,
          toStatus: row.status,
          fromAssigneeId: userId,
          fromAssigneeName: prevUser?.name ?? null,
        })
        await client.query(
          'UPDATE conversation SET assignee_user_id=NULL, staff_activity_at=clock_timestamp() WHERE id=$1',
          [row.id],
        )
      }
    }
    return rows.length
  })
}

export async function releaseInactiveInboxAssignees(pool: Pool, limit = 50) {
  const { rows } = await pool.query<{ org_id: string; assignee_user_id: string; suspended_at: Date | null }>(
    `SELECT DISTINCT c.org_id, c.assignee_user_id, m.suspended_at
     FROM conversation c
     LEFT JOIN member m ON m.organization_id = c.org_id AND m.user_id = c.assignee_user_id
     LEFT JOIN "user" u ON u.id = c.assignee_user_id
     WHERE c.status IN ('open', 'pending', 'snoozed')
       AND c.assignee_user_id IS NOT NULL
       AND (
         m.id IS NULL
         OR m.suspended_at IS NOT NULL
         OR coalesce(u.banned, false) = true
         OR coalesce(u.is_anonymous, false) = true
         OR NOT (string_to_array(m.role, ',') && ARRAY['owner', 'manager', 'contributor'])
       )
     LIMIT $1`,
    [limit],
  )
  let released = 0
  for (const row of rows) {
    const reason: MemberReleaseReason = row.suspended_at ? 'member_suspended' : 'member_removed'
    released += await releaseMemberInboxAssignments(pool, row.org_id, row.assignee_user_id, reason)
  }
  return released
}

function receipt(item: { id: string; seq: string | number; created_at: Date }) {
  return { id: item.id, seq: Number(item.seq), createdAt: item.created_at }
}
