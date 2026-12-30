import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { createError } from 'h3'
import { uuidv7 } from 'uuidv7'
import { z } from 'zod'
import { conversation, conversationItem, member, post, scheduledTask, user } from '../db/schemas'
import { agentRuntime, withAgentRuntime } from '../lib/agent/runtime'
import { deliverReplyNow } from '../lib/inbox/email'
import { requestSchedule } from '../lib/inbox/platform'
import { listConversations as queryConversations, listMentions as queryMentions } from '../lib/inbox/queries'
import { isPlaceholderExternalEmail, resolveExternalDisplayEmail } from '../lib/integrations/slack-identity'
import { addInternalNote, staffCommand, type StaffCommand } from '../lib/inbox/service'
import type { InboxStatus } from '../../shared/inbox/state'
import { contentError, isModerator, type ContentContext, type ContentReader } from './content-context'
import type { CursorPageInput } from './query-pagination'

const seqCursorSchema = z.strictObject({ v: z.literal(1), filter: z.string(), seq: z.number().int().positive() })
const memberCursorSchema = z.strictObject({ v: z.literal(1), filter: z.string(), rank: z.number().int().min(0).max(2), key: z.string(), id: z.string().min(1) })

function invalidCursor() {
  return createError({ statusCode: 400, message: 'This cursor is invalid for the current filters. Restart the list.', data: { code: 'INVALID_CURSOR' } })
}
async function cursorFingerprint(scope: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(scope)))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}
function parseRole(raw: string): 'owner' | 'manager' | 'contributor' | null {
  const parts = raw.split(',').map(part => part.trim())
  if (parts.includes('owner')) return 'owner'
  if (parts.includes('manager')) return 'manager'
  if (parts.includes('contributor')) return 'contributor'
  return null
}
function rethrowInboxError(error: unknown): never {
  const failure = error as { statusCode?: number; message?: string; data?: { code?: string } }
  const code = failure?.data?.code
  const message = failure?.message ?? 'The operation could not be completed'
  if (code === 'invalid_cursor') throw invalidCursor()
  if (failure?.statusCode === 403 || code === 'forbidden') throw contentError(403, message)
  if (failure?.statusCode === 404 || code === 'conversation_not_found' || code === 'item_not_found') throw contentError(404, message)
  if (failure?.statusCode && failure.statusCode < 500) throw contentError(failure.statusCode, message)
  throw error
}

const takeoverPendingExpr = sql<boolean>`("conversation"."status" = 'ai_handling' AND EXISTS(
  SELECT 1 FROM agent_run r
  JOIN conversation_item trigger_item ON trigger_item.id = r.trigger_item_id
  JOIN conversation_item sys_item ON sys_item.conversation_id = r.conversation_id AND sys_item.seq > trigger_item.seq
  WHERE r.conversation_id = "conversation"."id" AND r.status = 'running' AND sys_item.author_type = 'system'
    AND sys_item.content->'parts' @> jsonb_build_array(jsonb_build_object('type', 'system_event', 'kind', 'takeover_requested', 'runId', r.id::text))
))`

export async function conversationRecord(context: ContentReader, id: string) {
  const [row] = await context.db.select({
    id: conversation.id, orgId: conversation.orgId, userId: conversation.userId,
    status: conversation.status, takeoverPending: takeoverPendingExpr,
    priority: conversation.priority, stateDueAt: conversation.stateDueAt,
    assigneeUserId: conversation.assigneeUserId, title: conversation.title,
    previewText: conversation.previewText, lastMessageAt: conversation.lastMessageAt,
    staffActivityAt: conversation.staffActivityAt, waitingSince: conversation.waitingSince,
    lastSeq: conversation.lastSeq, createdAt: conversation.createdAt,
  }).from(conversation).where(and(eq(conversation.id, id), eq(conversation.orgId, context.orgId), sql`${conversation.lastSeq} > 0`))
  if (!row) throw contentError(404, 'Conversation not found')
  return row
}

export async function listMembers(context: ContentReader, input: CursorPageInput) {
  const fingerprint = await cursorFingerprint({ kind: 'inbox_members', organizationId: context.orgId })
  const roleRank = sql<number>`CASE WHEN 'owner' = ANY(string_to_array(${member.role}, ',')) THEN 0 WHEN 'manager' = ANY(string_to_array(${member.role}, ',')) THEN 1 ELSE 2 END`
  const sortKey = sql<string>`lower(coalesce(${user.name}, ${user.email}, ${user.id}))`
  let after
  if (input.cursor) {
    try {
      const cursor = memberCursorSchema.parse(JSON.parse(atob(input.cursor)))
      if (cursor.filter !== fingerprint) throw invalidCursor()
      after = sql`(${roleRank}, ${sortKey}, ${user.id}) > (${cursor.rank}::integer, ${cursor.key}::text, ${cursor.id}::text)`
    } catch { throw invalidCursor() }
  }
  const rows = await context.db.select({ id: user.id, name: user.name, image: user.image, role: member.role, rank: roleRank, sortKey })
    .from(member).innerJoin(user, eq(user.id, member.userId))
    .where(and(
      eq(member.organizationId, context.orgId),
      sql`${member.suspendedAt} IS NULL`,
      sql`coalesce(${user.isAnonymous}, false) = false`,
      sql`coalesce(${user.banned}, false) = false`,
      sql`string_to_array(${member.role}, ',') && ARRAY['owner', 'manager', 'contributor']`,
      after,
    )).orderBy(asc(roleRank), asc(sortKey), asc(user.id)).limit(input.limit + 1)
  const items = rows.slice(0, input.limit)
  const last = items.at(-1)
  return {
    items: items.map(row => ({ id: row.id, name: row.name, image: row.image, role: parseRole(row.role) ?? 'contributor' })),
    nextCursor: rows.length > input.limit && last ? btoa(JSON.stringify({ v: 1, filter: fingerprint, rank: last.rank, key: last.sortKey, id: last.id })) : null,
  }
}

export interface InboxConversationListInput extends CursorPageInput {
  queue?: 'mine' | 'unassigned' | 'all'
  status?: InboxStatus | 'all'
  assigneeId?: string | null
  priority?: 'normal' | 'high'
  query?: string
  sort?: 'activity_desc' | 'waiting_asc' | 'started_desc' | 'priority_desc'
}
export async function listConversations(context: ContentContext, input: InboxConversationListInput) {
  const queue = input.queue ?? 'all'
  if (input.assigneeId !== undefined && queue !== 'all') throw contentError(400, 'assignee_id can only be used when queue is all')
  const assignee = input.assigneeId === undefined ? 'anyone' : input.assigneeId === null ? 'unassigned' : input.assigneeId
  try {
    return await withAgentRuntime(context.event, () => queryConversations(agentRuntime(context.event), context.orgId, {
      queue,
      status: input.status ?? 'open',
      assignee,
      priority: input.priority ?? 'all',
      q: input.query ?? '',
      sort: input.sort,
      cursor: input.cursor,
      limit: input.limit,
    }, context.userId))
  } catch (error) { rethrowInboxError(error) }
}

export async function listMessages(context: ContentReader, input: CursorPageInput & { conversationId: string; sort?: 'created_asc' | 'created_desc' }) {
  await conversationRecord(context, input.conversationId)
  const ascending = input.sort !== 'created_desc'
  const fingerprint = await cursorFingerprint({ kind: 'inbox_messages', organizationId: context.orgId, filter: { conversation_id: input.conversationId, sort: input.sort ?? 'created_asc' }, ascending })
  let after
  if (input.cursor) {
    try {
      const cursor = seqCursorSchema.parse(JSON.parse(atob(input.cursor)))
      if (cursor.filter !== fingerprint) throw invalidCursor()
      after = sql`${conversationItem.seq} ${sql.raw(ascending ? '>' : '<')} ${cursor.seq}::bigint`
    } catch { throw invalidCursor() }
  }
  const rows = await context.db.select({
    id: conversationItem.id, conversationId: conversationItem.conversationId, seq: conversationItem.seq,
    authorType: conversationItem.authorType, authorUserId: conversationItem.authorUserId,
    content: conversationItem.content, context: conversationItem.context,
    agentRunId: conversationItem.agentRunId, createdAt: conversationItem.createdAt,
    authorName: user.name, authorImage: user.image, authorIsAnonymous: user.isAnonymous,
  }).from(conversationItem).leftJoin(user, eq(user.id, conversationItem.authorUserId))
    .where(and(eq(conversationItem.conversationId, input.conversationId), after))
    .orderBy(ascending ? asc(conversationItem.seq) : desc(conversationItem.seq)).limit(input.limit + 1)
  const slice = rows.slice(0, input.limit)
  const staffIds = slice.filter(row => row.authorType === 'staff').map(row => row.id)
  const emailTasks = staffIds.length
    ? await context.db.select({
        itemId: scheduledTask.itemId, status: scheduledTask.status, result: scheduledTask.result,
        manualRetry: scheduledTask.manualRetry, deliveryMode: scheduledTask.deliveryMode,
      }).from(scheduledTask).where(and(eq(scheduledTask.kind, 'inbox_email'), eq(scheduledTask.refId, input.conversationId), inArray(scheduledTask.itemId, staffIds)))
    : []
  const emails = new Map(emailTasks.map(task => [task.itemId, {
    deliveryMode: task.deliveryMode,
    status: (task.result ?? (task.status === 'cancelled' ? 'skipped' : 'pending')) as 'pending' | 'skipped' | 'accepted' | 'failed' | 'unavailable',
    canRetry: task.status === 'done' && task.result === 'failed' && !task.manualRetry,
  }]))
  const last = slice.at(-1)
  return {
    items: slice.map(row => ({
      id: row.id,
      conversationId: row.conversationId,
      seq: Number(row.seq),
      authorType: row.authorType,
      author: row.authorUserId ? { id: row.authorUserId, name: row.authorName, image: row.authorImage, isAnonymous: !!row.authorIsAnonymous } : null,
      content: row.content,
      context: row.context,
      agentRunId: row.agentRunId,
      createdAt: row.createdAt,
      email: row.authorType === 'staff' ? (emails.get(row.id) ?? null) : null,
    })),
    nextCursor: rows.length > input.limit && last ? btoa(JSON.stringify({ v: 1, filter: fingerprint, seq: Number(last.seq) })) : null,
  }
}

export async function getConversation(context: ContentReader, id: string) {
  const row = await conversationRecord(context, id)
  const [customerRow] = await context.db.select({
    id: user.id, name: user.name, image: user.image,
    isAnonymous: sql<boolean>`coalesce(${user.isAnonymous}, false)`,
    email: user.email,
  }).from(user).where(eq(user.id, row.userId))
  let customerEmail: string | null = null
  if (customerRow && !customerRow.isAnonymous) {
    customerEmail = isPlaceholderExternalEmail(customerRow.email)
      ? await resolveExternalDisplayEmail(context.db, context.orgId, row.userId)
      : customerRow.email
  }
  const customer = customerRow
    ? { ...customerRow, email: customerEmail }
    : undefined
  const [assignee] = row.assigneeUserId
    ? await context.db.select({ id: user.id, name: user.name, image: user.image }).from(user).where(eq(user.id, row.assigneeUserId))
    : [null]
  const sourceFeedbackRows = await context.db.select({ id: post.id, slug: post.slug, title: post.title, status: post.status, visibility: post.visibility })
    .from(post).where(and(
      eq(post.orgId, context.orgId),
      sql`(${post.sourceConversationId} = ${id}::uuid OR EXISTS (SELECT 1 FROM post_external_link pel WHERE pel.org_id = ${post.orgId} AND pel.post_id = ${post.id} AND pel.conversation_id = ${id}::uuid))`,
    ))
    .orderBy(desc(post.createdAt), desc(post.id)).limit(20)
  const sourceFeedback = sourceFeedbackRows.map(r => ({ ...r, visibility: r.visibility === 'private' ? ('private' as const) : ('public' as const) }))
  const preview = await listMessages(context, { conversationId: id, limit: 5, sort: 'created_desc' })
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    takeoverPending: row.takeoverPending,
    priority: row.priority ? ('high' as const) : ('normal' as const),
    stateDueAt: row.stateDueAt,
    lastSeq: Number(row.lastSeq),
    lastMessageAt: row.lastMessageAt,
    staffActivityAt: row.staffActivityAt ?? row.lastMessageAt,
    waitingSince: row.waitingSince ?? null,
    previewText: row.previewText,
    createdAt: row.createdAt,
    assignee: row.assigneeUserId ? (assignee ?? { id: row.assigneeUserId, name: null, image: null }) : null,
    customer: customer ?? { id: row.userId, name: null, image: null, isAnonymous: false, email: null },
    sourceFeedback,
    messages: preview.items,
    nextMessageCursor: preview.nextCursor,
  }
}

export async function listMentions(context: ContentContext, input: CursorPageInput & { unreadOnly?: boolean }) {
  try {
    return await withAgentRuntime(context.event, () => queryMentions(agentRuntime(context.event), context.orgId, context.userId, {
      filter: input.unreadOnly ? 'unread' : 'all',
      cursor: input.cursor,
      limit: input.limit,
    }))
  } catch (error) { rethrowInboxError(error) }
}

async function runCommand(context: ContentContext, conversationId: string, command: StaffCommand) {
  try {
    const result = await withAgentRuntime(context.event, () =>
      staffCommand(agentRuntime(context.event), conversationId, context.orgId, context.userId, command, { canModerate: isModerator(context) }),
    )
    context.afterCommit.push(() => requestSchedule(context.event))
    return result
  } catch (error) { rethrowInboxError(error) }
}

export async function createReply(context: ContentContext, conversationId: string, input: { content: string; notifyByEmail?: boolean; expectedLastSeq?: number }) {
  const text = input.content.trim()
  if (!text) throw contentError(400, 'Content is required')
  const content = { parts: [{ type: 'text' as const, text }] }
  try {
    return await withAgentRuntime(context.event, async () => {
      const runtime = agentRuntime(context.event)
      const result = await staffCommand(runtime, conversationId, context.orgId, context.userId, {
        action: 'reply',
        requestId: uuidv7(),
        expectedLastSeq: input.expectedLastSeq,
        content,
        notifyByEmail: input.notifyByEmail,
      }, { canModerate: isModerator(context) })
      let email = null
      if (input.notifyByEmail) {
        email = await deliverReplyNow(runtime, context.orgId, conversationId, result.item.id)
      } else {
        const { rows: [task] } = await runtime.pool.query(
          "SELECT status,result,manual_retry,delivery_mode FROM scheduled_task WHERE kind='inbox_email' AND item_id=$1",
          [result.item.id],
        )
        email = task ? {
          status: (task.result ?? 'pending') as 'pending' | 'skipped' | 'accepted' | 'failed' | 'unavailable',
          deliveryMode: task.delivery_mode as 'auto' | 'immediate',
          canRetry: task.status === 'done' && task.result === 'failed' && !task.manual_retry,
        } : null
      }
      context.afterCommit.push(() => requestSchedule(context.event))
      return {
        id: result.item.id,
        conversationId,
        seq: result.item.seq,
        authorType: 'staff' as const,
        author: result.conversation.assignee ? { ...result.conversation.assignee, isAnonymous: false } : null,
        content,
        createdAt: result.item.createdAt,
        email,
        conversationStatus: result.conversation.status,
        stateDueAt: result.conversation.stateDueAt,
        assignee: result.conversation.assignee,
      }
    })
  } catch (error) { rethrowInboxError(error) }
}

export async function createNote(context: ContentContext, conversationId: string, input: { content: string; mentionUserIds?: string[] }) {
  const text = input.content.trim()
  if (!text) throw contentError(400, 'Content is required')
  const mentions = [...new Set(input.mentionUserIds ?? [])].filter(id => id !== context.userId)
  if (mentions.length) {
    const valid = await context.db.select({ id: user.id }).from(member).innerJoin(user, eq(user.id, member.userId)).where(and(
      eq(member.organizationId, context.orgId),
      inArray(member.userId, mentions),
      sql`${member.suspendedAt} IS NULL`,
      sql`coalesce(${user.isAnonymous}, false) = false`,
      sql`coalesce(${user.banned}, false) = false`,
      sql`string_to_array(${member.role}, ',') && ARRAY['owner', 'manager', 'contributor']`,
    ))
    if (valid.length !== mentions.length) throw contentError(400, 'Every mentioned user must be an active inbox member of this organization')
  }
  try {
    const result = await withAgentRuntime(context.event, () =>
      addInternalNote(agentRuntime(context.event), conversationId, context.orgId, context.userId, {
        requestId: uuidv7(),
        text,
        mentionUserIds: mentions,
      }),
    )
    return {
      id: result.item.id,
      conversationId,
      seq: result.item.seq,
      authorType: result.item.authorType,
      author: result.item.author,
      content: result.item.content,
      createdAt: result.item.createdAt,
      conversationStatus: result.conversation.status,
      stateDueAt: result.conversation.stateDueAt,
      assignee: result.conversation.assignee,
    }
  } catch (error) { rethrowInboxError(error) }
}

export async function updateConversation(context: ContentContext, conversationId: string, input: { priority: 'normal' | 'high'; expectedLastSeq?: number }) {
  const result = await runCommand(context, conversationId, { action: 'set_priority', requestId: uuidv7(), expectedLastSeq: input.expectedLastSeq, priority: input.priority })
  return result.conversation
}
export async function takeoverConversation(context: ContentContext, conversationId: string, input: { fromAssignee?: boolean; expectedLastSeq?: number }) {
  if (input.fromAssignee && input.expectedLastSeq !== undefined) throw contentError(400, 'expected_last_seq is not supported when taking over from an assignee')
  const command: StaffCommand = input.fromAssignee
    ? { action: 'takeover_assignee', requestId: uuidv7() }
    : { action: 'takeover', requestId: uuidv7(), expectedLastSeq: input.expectedLastSeq }
  const result = await runCommand(context, conversationId, command)
  return result.conversation
}
export async function assignConversation(context: ContentContext, conversationId: string, input: { assigneeId: string | null; expectedAssigneeId?: string | null }) {
  const result = await runCommand(context, conversationId, {
    action: 'assign',
    requestId: uuidv7(),
    assigneeUserId: input.assigneeId,
    ...(input.expectedAssigneeId !== undefined ? { expectedAssigneeUserId: input.expectedAssigneeId } : {}),
  })
  return result.conversation
}
export async function snoozeConversation(context: ContentContext, conversationId: string, input: { wakeAt: string; expectedLastSeq?: number }) {
  const result = await runCommand(context, conversationId, { action: 'snooze', requestId: uuidv7(), expectedLastSeq: input.expectedLastSeq, wakeAt: input.wakeAt, timeZone: 'UTC' })
  return result.conversation
}
export async function resumeConversation(context: ContentContext, conversationId: string, expectedLastSeq?: number) {
  const result = await runCommand(context, conversationId, { action: 'resume', requestId: uuidv7(), expectedLastSeq })
  return result.conversation
}
export async function closeConversation(context: ContentContext, conversationId: string, expectedLastSeq?: number) {
  const result = await runCommand(context, conversationId, { action: 'close', requestId: uuidv7(), expectedLastSeq })
  return result.conversation
}
