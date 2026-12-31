import { inboxRoute, parseInbox } from '../../../../../lib/inbox/http'
import { inboxFeedbackDraftSchema } from '../../../../../../shared/schemas/integration'
import { draftFeedbackFromMessage } from '../../../../../lib/integrations/feedback-draft'
import { integrationConnection, normalizeSlackSettings } from '../../../../../db/schemas'
import { and, eq } from 'drizzle-orm'
import type { Content } from '../../../../../../shared/agent/content'
import type { ConversationMetadata } from '../../../../../db/schemas/widget'

export default inboxRoute(async ({ event, runtime, orgId, userId, id }) => {
  const input = parseInbox(inboxFeedbackDraftSchema, await readBody(event))

  const { rows: [conv] } = await runtime.pool.query<{
    id: string
    metadata: ConversationMetadata | null
  }>(
    'SELECT id, metadata FROM conversation WHERE id = $1 AND org_id = $2 LIMIT 1',
    [id, orgId],
  )
  if (!conv) throw createError({ statusCode: 404, message: 'Conversation not found' })

  const { rows: [item] } = await runtime.pool.query<{
    id: string
    content: Content
  }>(
    'SELECT id, content FROM conversation_item WHERE id = $1 AND conversation_id = $2 LIMIT 1',
    [input.itemId, id],
  )
  if (!item) throw createError({ statusCode: 404, message: 'Message not found' })

  const messageText = (item.content?.parts ?? [])
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
    .map(p => p.text)
    .join('\n')
    .trim()

  const { rows: recentItems } = await runtime.pool.query<{
    id: string
    author_type: string
    content: Content
  }>(
    `SELECT id, author_type, content
     FROM conversation_item
     WHERE conversation_id = $1 AND author_type IN ('customer', 'staff', 'agent')
     ORDER BY seq DESC
     LIMIT 6`,
    [id],
  )
  const contextText = [...recentItems]
    .reverse()
    .filter(r => r.id !== item.id)
    .map((r) => {
      const text = (r.content?.parts ?? [])
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text)
        .join(' ')
        .trim()
      return text ? `${r.author_type}: ${text}` : ''
    })
    .filter(Boolean)
    .join('\n')

  const db = useDB()
  let defaultBoardId: string | null = null
  const connId = conv.metadata?.slack?.connectionId
  if (connId) {
    const [conn] = await db
      .select({ settings: integrationConnection.settings })
      .from(integrationConnection)
      .where(and(eq(integrationConnection.id, connId), eq(integrationConnection.orgId, orgId)))
      .limit(1)
    if (conn) defaultBoardId = normalizeSlackSettings(conn.settings).fbDefaultBoardId
  }

  return await draftFeedbackFromMessage(db, {
    orgId,
    text: messageText,
    contextText,
    defaultBoardId,
    userId,
  })
})
