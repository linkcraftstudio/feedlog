import { z } from 'zod/v4'
import {
  agentError,
  agentRuntime,
  lockConversation,
  transaction,
  widgetActor,
  withAgentRuntime,
} from '#layers/feedlog/server/lib/agent/runtime'
import { isGuestSession } from '#layers/feedlog/server/utils/guest'

const contactBodySchema = z.object({
  email: z.string()
    .trim()
    .toLowerCase()
    .max(320, 'Email must be 320 characters or less')
    .pipe(z.email('Invalid email address')),
})

// POST /api/widget/conversations/:id/contact — anonymous visitor submits or updates a contact email.
export default defineEventHandler(event => withAgentRuntime(event, async () => {
  const actor = await widgetActor(event)
  const id = z.uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) agentError(404, 'conversation_not_found', 'Conversation not found')

  const parsed = contactBodySchema.safeParse(await readBody(event).catch(() => null))
  if (!parsed.success) {
    agentError(422, 'invalid_email', parsed.error.issues[0]?.message || 'Invalid email address')
  }

  const email = parsed.data.email
  const runtime = agentRuntime(event)

  return transaction(runtime, async (client) => {
    const row = await lockConversation(client, id.data, actor)

    if (!isGuestSession(actor.session)) {
      agentError(409, 'contact_not_allowed', 'Contact email collection is only available for anonymous visitors')
    }

    const inHumanStage = ['open', 'pending', 'snoozed'].includes(row.status)
    if (!inHumanStage) {
      const { rowCount: hasCollectCard } = await client.query(
        `SELECT 1 FROM conversation_item
          WHERE conversation_id = $1
            AND author_type = 'system'
            AND content->'parts' @> '[{"type":"contact_collect"}]'::jsonb
          LIMIT 1`,
        [id.data],
      )
      if (!hasCollectCard) {
        agentError(409, 'contact_not_allowed', 'Contact email can only be submitted after handoff to human support')
      }
    }

    const updatedAt = new Date().toISOString()
    await client.query(
      `UPDATE conversation
        SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{contact}', $2::jsonb, true)
        WHERE id = $1`,
      [id.data, JSON.stringify({ email, updatedAt })],
    )

    return {
      contactEmail: email,
      updatedAt,
    }
  })
}))
