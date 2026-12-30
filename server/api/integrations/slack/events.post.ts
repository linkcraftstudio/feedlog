import { getRequestURL } from 'h3'
import { agentRuntime, withAgentRuntime } from '../../../lib/agent/runtime'
import { verifySlackSignature } from '../../../lib/integrations/slack-client'
import { handleSlackEventPayload, type SlackEventEnvelope } from '../../../lib/integrations/slack-inbound'

export default defineEventHandler(async (event) => {
  const rawBody = (await readRawBody(event, 'utf8')) || ''
  const tsHeader = getHeader(event, 'x-slack-request-timestamp')
  const sigHeader = getHeader(event, 'x-slack-signature')

  if (!verifySlackSignature(rawBody, tsHeader, sigHeader)) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Slack signature' })
  }

  let payload: SlackEventEnvelope
  try {
    payload = JSON.parse(rawBody || '{}') as SlackEventEnvelope
  } catch {
    throw createError({ statusCode: 400, statusMessage: 'Invalid JSON payload' })
  }

  // Slack URL verification must respond synchronously with the challenge
  if (payload.type === 'url_verification') {
    return { challenge: payload.challenge }
  }

  // Acknowledge within 3s and process asynchronously
  const requestOrigin = getRequestURL(event).origin
  const run = withAgentRuntime(event, async () => {
    const runtime = agentRuntime(event)
    await handleSlackEventPayload(useDB(), runtime.pool, payload, {
      runtime,
      requestOrigin,
    })
  }).catch((err) => {
    console.error('[slack] event handling failed', err)
  })

  if (typeof event.waitUntil === 'function') {
    event.waitUntil(run)
  } else {
    await run
  }

  return { ok: true }
})
