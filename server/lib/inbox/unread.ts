import type { InboxRuntime } from './service'

// Read positions live in the browser; the server only supplies current activity.
export async function inboxOpenActivity(runtime: InboxRuntime, orgId: string, userId?: string) {
  if (userId) {
    const { rows } = await runtime.pool.query<{ id: string; attention_seq: string | number }>(
      `SELECT c.id,
        coalesce((
          SELECT max(i.seq) FROM conversation_item i
          WHERE i.conversation_id = c.id
            AND (
              i.author_type = 'customer'
              OR (i.author_type = 'system' AND (
                i.content @> '{"parts":[{"type":"system_event","kind":"handoff"}]}'::jsonb
                OR i.content @> '{"parts":[{"type":"system_event","kind":"resumed","reason":"timeout"}]}'::jsonb
                OR (
                  i.author_user_id IS DISTINCT FROM $2
                  AND i.content->'parts' @> jsonb_build_array(jsonb_build_object('type','system_event','kind','assigned','toAssigneeId',$2::text))
                )
              ))
            )
        ), 0) AS attention_seq
       FROM conversation c
       WHERE c.org_id = $1 AND c.status = 'open' AND c.last_seq > 0
         AND (c.assignee_user_id IS NULL OR c.assignee_user_id = $2)`,
      [orgId, userId],
    )
    return rows.map((row) => ({ id: row.id, attentionSeq: Number(row.attention_seq) }))
  }
  const { rows } = await runtime.pool.query<{ id: string; attention_seq: string | number }>(
    `SELECT c.id,
      coalesce((SELECT max(i.seq) FROM conversation_item i WHERE i.conversation_id=c.id
        AND (i.author_type='customer' OR (i.author_type='system'
          AND (
            i.content @> '{"parts":[{"type":"system_event","kind":"handoff"}]}'::jsonb
            OR i.content @> '{"parts":[{"type":"system_event","kind":"resumed","reason":"timeout"}]}'::jsonb
          )))),0) AS attention_seq
      FROM conversation c WHERE c.org_id=$1 AND c.status='open' AND c.last_seq>0`,
    [orgId],
  )
  return rows.map((row) => ({ id: row.id, attentionSeq: Number(row.attention_seq) }))
}

export async function inboxSummary(runtime: InboxRuntime, orgId: string, userId: string) {
  const [openConversations, countsResult, mentionsResult] = await Promise.all([
    inboxOpenActivity(runtime, orgId, userId),
    runtime.pool.query<{ mine_open: string; unassigned_open: string }>(
      `SELECT
        count(*) FILTER (WHERE assignee_user_id = $2) AS mine_open,
        count(*) FILTER (WHERE assignee_user_id IS NULL) AS unassigned_open
       FROM conversation
       WHERE org_id = $1 AND status = 'open' AND last_seq > 0`,
      [orgId, userId],
    ),
    runtime.pool.query<{ unread_count: string; conversation_ids: string[] | null }>(
      `SELECT
        count(*) AS unread_count,
        array_agg(DISTINCT conversation_id) AS conversation_ids
       FROM inbox_mention
       WHERE org_id = $1 AND mentioned_user_id = $2 AND read_at IS NULL`,
      [orgId, userId],
    ),
  ])
  const counts = countsResult.rows[0]
  const mentions = mentionsResult.rows[0]
  return {
    openCount: openConversations.length,
    mineOpenCount: Number(counts?.mine_open ?? 0),
    unassignedOpenCount: Number(counts?.unassigned_open ?? 0),
    unreadMentionCount: Number(mentions?.unread_count ?? 0),
    unreadMentionConversationIds: mentions?.conversation_ids ?? [],
    openConversations,
  }
}
