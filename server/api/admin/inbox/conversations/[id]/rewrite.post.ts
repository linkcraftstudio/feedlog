import { inboxRoute, parseInbox } from '../../../../../lib/inbox/http'
import {
  isInboxAssistConfigured,
  loadRewriteContext,
  rewriteDraft,
  RewriteError,
} from '../../../../../lib/inbox/rewrite'
import { rewriteInput } from '../../../../../../shared/inbox/schemas'

function mapRewriteError(err: RewriteError) {
  switch (err.code) {
    case 'not_found':
      return createError({ statusCode: 404, message: err.message })
    case 'forbidden':
      return createError({ statusCode: 403, message: err.message, data: { code: 'forbidden' } })
    case 'state_conflict':
      return createError({ statusCode: 409, message: err.message, data: { code: 'state_conflict' } })
    case 'too_long':
      return createError({ statusCode: 422, message: err.message, data: { code: 'rewrite_too_long' } })
    case 'not_configured':
      return createError({ statusCode: 503, message: err.message, data: { code: 'ai_assist_unconfigured' } })
    default:
      return createError({ statusCode: 503, message: err.message, data: { code: 'rewrite_failed' } })
  }
}

export default inboxRoute(async ({ event, runtime, orgId, userId, id }) => {
  const input = parseInbox(rewriteInput, await readBody(event))

  const [userAllowed, orgAllowed] = await Promise.all([
    checkRateLimit(`inbox-rewrite-user:${userId}`, { limit: 30, windowSeconds: 60 }),
    checkRateLimit(`inbox-rewrite-org:${orgId}`, { limit: 120, windowSeconds: 60 }),
  ])
  if (!userAllowed || !orgAllowed) {
    throw createError({
      statusCode: 429,
      message: 'Too many rewrite requests',
      data: { code: 'rate_limited' },
    })
  }

  if (!isInboxAssistConfigured()) {
    throw createError({
      statusCode: 503,
      message: 'AI rewrite is not configured',
      data: { code: 'ai_assist_unconfigured' },
    })
  }

  const abort = new AbortController()
  const res = event.node?.res
  const onClose = () => {
    if (res && !res.writableEnded) abort.abort()
  }
  res?.on('close', onClose)

  try {
    const { customerName, conversation } = await loadRewriteContext(runtime.pool, {
      conversationId: id,
      orgId,
      userId,
      action: input.action,
    })

    const result = await rewriteDraft({
      action: input.action,
      text: input.text,
      customerName,
      conversation,
      fallbackLocale: input.workingLocale,
      signal: abort.signal,
    })

    publishDomainEvent(event, createDomainEvent({
      name: 'inbox.ai-rewritten',
      orgId,
      userId,
      data: {
        conversationId: id,
        action: input.action,
        unchanged: result.unchanged,
      },
    }))

    return result
  } catch (err) {
    if (err instanceof RewriteError) {
      if (err.code === 'aborted') {
        setResponseStatus(event, 204)
        return null
      }
      if (!['not_found', 'forbidden', 'state_conflict', 'too_long'].includes(err.code)) {
        console.warn('[inbox-rewrite] Failed', {
          orgId,
          conversationId: id,
          action: input.action,
          code: err.code,
          message: err.message,
        })
      }
      throw mapRewriteError(err)
    }
    throw err
  } finally {
    res?.off('close', onClose)
  }
})
