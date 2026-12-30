import { getRequestURL } from 'h3'
import { assertConversationImage } from '../../../../../lib/inbox/attachments'
import { inboxRoute, parseInbox } from '../../../../../lib/inbox/http'
import { replyInput } from '../../../../../../shared/inbox/schemas'
import { normalizeLanguageCode, normalizeLocale } from '../../../../../../shared/constants/locales'
import { staffCommand } from '../../../../../lib/inbox/service'
import { deliverReplyNow } from '../../../../../lib/inbox/email'
import { deliverSlackInboxReply } from '../../../../../lib/integrations/slack-outbound'
import { computeTranslationHash } from '../../../../../lib/translation'
import { extractConversationItemFields } from '../../../../../lib/inbox/translation'
import type { Content } from '../../../../../../shared/agent/content'

export default inboxRoute(async ({ event, runtime, orgId, userId, canModerate, id }) => {
  const input = parseInbox(replyInput, await readBody(event))
  const images = input.content.parts.filter((part) => part.type === 'image')
  if (images.length) {
    const {
      rows: [conversation],
    } = await runtime.pool.query('SELECT user_id FROM conversation WHERE id=$1 AND org_id=$2', [id, orgId])
    if (!conversation) throw createError({ statusCode: 404, message: 'Conversation not found' })
    for (const part of images) {
      assertConversationImage(part.storage_key, useRuntimeConfig(event).public.uploadPrefix, orgId)
      const file = await blobStorage.get(part.storage_key)
      if (!file || !file.type.startsWith('image/') || file.size > 16 * 1024 * 1024)
        throw createError({ statusCode: 422, message: 'Image unavailable' })
    }
  }

  // Never silently mutate or auto-translate staff replies on send:
  // store the exact reviewed message in `conversation_item.content` for audit integrity.
  const result = await staffCommand(
    runtime,
    id,
    orgId,
    userId,
    {
      requestId: input.requestId,
      expectedLastSeq: input.expectedLastSeq,
      content: input.content,
      notifyByEmail: input.notifyByEmail,
      action: 'reply',
    },
    { canModerate },
  )

  // Optional side-effect: if the agent translated their draft before sending,
  // cache the original draft for timeline readers using its detected language.
  const cacheLocale = normalizeLocale(input.translationCache?.locale)
  const cacheText = input.translationCache?.text?.trim()
  const sourceLocale = normalizeLanguageCode(input.translationCache?.sourceLocale)
  if (cacheLocale && cacheLocale !== sourceLocale && cacheText) {
    try {
      let applied = false
      const translatedParts: Content['parts'] = input.content.parts.map((part) => {
        if (part.type === 'text' && !applied) {
          applied = true
          return { ...part, text: cacheText }
        }
        return part
      })
      const sourceHash = computeTranslationHash(extractConversationItemFields(input.content.parts))
      await runtime.pool.query(
        `INSERT INTO content_translation(entity_type,entity_id,locale,org_id,source_locale,source_hash,status,payload,updated_at)
         VALUES('conversation_item',$1,$2,$3,$4,$5,'ready',$6::jsonb,clock_timestamp())
         ON CONFLICT(entity_type,entity_id,locale) DO UPDATE SET
           source_locale=excluded.source_locale,
           source_hash=excluded.source_hash,
           status='ready',
           payload=excluded.payload,
           updated_at=clock_timestamp()`,
        [result.item.id, cacheLocale, orgId, sourceLocale ?? null, sourceHash, JSON.stringify({ parts: translatedParts })],
      )
    } catch {
      // Non-fatal cache write failure
    }
  }

  setResponseStatus(event, result.replayed ? 200 : 201)
  if ((result.conversation.channel ?? 'widget') === 'slack') {
    if (result.replayed) {
      return { ...result, email: null, slackDelivery: { status: 'sent' as const } }
    }
    const slackDelivery = await deliverSlackInboxReply(runtime.pool, useDB(), {
      orgId,
      conversationId: id,
      itemId: result.item.id,
      staffUserId: userId,
      content: input.content,
      requestOrigin: getRequestURL(event).origin,
    })
    return { ...result, email: null, slackDelivery }
  }
  if (input.notifyByEmail) {
    return { ...result, email: await deliverReplyNow(runtime, orgId, id, result.item.id) }
  }
  const { rows: [task] } = await runtime.pool.query("SELECT status,result,manual_retry,delivery_mode FROM scheduled_task WHERE kind='inbox_email' AND item_id=$1", [result.item.id])
  const email = task ? { status: task.result ?? 'pending', deliveryMode: task.delivery_mode, canRetry: task.status === 'done' && task.result === 'failed' && !task.manual_retry } : null
  return { ...result, email }
})
