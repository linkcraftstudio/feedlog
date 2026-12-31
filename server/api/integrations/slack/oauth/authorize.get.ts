import crypto from 'node:crypto'
import { and, eq, gt } from 'drizzle-orm'
import { getRequestURL, setCookie } from 'h3'
import { verification } from '../../../../db/schemas'
import { getSlackAppConfig, SLACK_BOT_SCOPES } from '../../../../lib/integrations/slack-client'

const STATE_TTL_SECONDS = 10 * 60
const OAUTH_STATE_COOKIE = 'feedlog_slack_oauth_state'

/**
 * Cross-host OAuth launch hop on `cfg.publicBaseUrl` (e.g. `auth.feedlog.ai` or `feedback-dev.feedlog.ai`).
 * Consumes a 60s one-time launch ticket minted by `/api/admin/integrations/slack/oauth/start`,
 * binds the `HttpOnly` state cookie directly to the callback host, and redirects to Slack OAuth.
 */
export default defineEventHandler(async (event) => {
  const reqUrl = getRequestURL(event)
  const cfg = getSlackAppConfig(reqUrl.origin)
  const query = getQuery(event)
  const ticket = typeof query.ticket === 'string' ? query.ticket.trim() : ''

  if (!ticket || !cfg.clientId) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid or expired OAuth launch ticket' })
  }

  const db = useDB()
  const [consumed] = await db
    .delete(verification)
    .where(and(
      eq(verification.identifier, `slack-oauth-launch:${ticket}`),
      gt(verification.expiresAt, new Date()),
    ))
    .returning({ value: verification.value })

  let stateToken = ''
  if (consumed?.value) {
    try {
      const parsed = JSON.parse(consumed.value) as { stateToken?: string }
      stateToken = typeof parsed.stateToken === 'string' ? parsed.stateToken.trim() : ''
    } catch {
      stateToken = ''
    }
  }

  if (!stateToken) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid or expired OAuth launch ticket' })
  }

  const stateHash = crypto.createHash('sha256').update(stateToken).digest('base64url')
  setCookie(event, OAUTH_STATE_COOKIE, stateHash, {
    httpOnly: true,
    sameSite: 'lax',
    secure: reqUrl.protocol === 'https:',
    path: '/api/integrations/slack/oauth',
    maxAge: STATE_TTL_SECONDS,
  })

  const redirectUri = `${cfg.publicBaseUrl}/api/integrations/slack/oauth/callback`
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    scope: SLACK_BOT_SCOPES.join(','),
    redirect_uri: redirectUri,
    state: stateToken,
  })

  return await sendRedirect(event, `https://slack.com/oauth/v2/authorize?${params.toString()}`, 302)
})
