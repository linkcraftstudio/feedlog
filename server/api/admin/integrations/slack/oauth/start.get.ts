import crypto from 'node:crypto'
import { getRequestURL, setCookie } from 'h3'
import { nanoid } from 'nanoid'
import { verification } from '../../../../../db/schemas'
import { getSlackAppConfig, SLACK_BOT_SCOPES } from '../../../../../lib/integrations/slack-client'

const STATE_TTL_MS = 10 * 60 * 1000
const LAUNCH_TICKET_TTL_MS = 60 * 1000
const OAUTH_STATE_COOKIE = 'feedlog_slack_oauth_state'

export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const orgSlug = event.context.orgSlug || ''
  const reqUrl = getRequestURL(event)
  const cfg = getSlackAppConfig(reqUrl.origin)

  if (!cfg.clientId || !cfg.clientSecret) {
    throw createError({
      statusCode: 503,
      message: 'Slack integration is not configured on this server (missing SLACK_CLIENT_ID / SLACK_CLIENT_SECRET).',
    })
  }

  const query = getQuery(event)
  const rawLocalePrefix = typeof query.localePrefix === 'string' && /^\/[a-z]{2}(?:-[A-Z]{2})?$/.test(query.localePrefix)
    ? query.localePrefix
    : ''

  const stateToken = crypto.randomBytes(24).toString('base64url')
  const db = useDB()
  await db.insert(verification).values({
    id: nanoid(),
    identifier: `slack-oauth:${stateToken}`,
    value: JSON.stringify({
      orgId,
      orgSlug,
      userId: session.user.id,
      returnOrigin: reqUrl.origin,
      localePrefix: rawLocalePrefix,
    }),
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  })

  const redirectUri = `${cfg.publicBaseUrl}/api/integrations/slack/oauth/callback`

  // When initiated from a different host than the fixed Slack callback origin
  // (e.g. `<slug>.feedlog.ai` -> `auth.feedlog.ai`, custom domain, or `localhost` -> `ngrok`),
  // bounce through `/api/integrations/slack/oauth/authorize` on `publicBaseUrl` via a 60s one-time
  // ticket so the host-only `HttpOnly` state-binding cookie is set on the exact callback host.
  if (cfg.publicBaseUrl && reqUrl.origin !== cfg.publicBaseUrl) {
    const launchTicket = crypto.randomBytes(24).toString('base64url')
    await db.insert(verification).values({
      id: nanoid(),
      identifier: `slack-oauth-launch:${launchTicket}`,
      value: JSON.stringify({ stateToken }),
      expiresAt: new Date(Date.now() + LAUNCH_TICKET_TTL_MS),
    })
    return await sendRedirect(
      event,
      `${cfg.publicBaseUrl}/api/integrations/slack/oauth/authorize?ticket=${encodeURIComponent(launchTicket)}`,
      302,
    )
  }

  const stateHash = crypto.createHash('sha256').update(stateToken).digest('base64url')
  setCookie(event, OAUTH_STATE_COOKIE, stateHash, {
    httpOnly: true,
    sameSite: 'lax',
    secure: reqUrl.protocol === 'https:',
    path: '/api/integrations/slack/oauth',
    maxAge: Math.floor(STATE_TTL_MS / 1000),
  })

  const params = new URLSearchParams({
    client_id: cfg.clientId,
    scope: SLACK_BOT_SCOPES.join(','),
    redirect_uri: redirectUri,
    state: stateToken,
  })

  return await sendRedirect(event, `https://slack.com/oauth/v2/authorize?${params.toString()}`, 302)
})
