import crypto from 'node:crypto'
import { and, asc, eq, gt, inArray, isNull, ne } from 'drizzle-orm'
import { deleteCookie, getCookie, getRequestURL } from 'h3'
import { uuidv7 } from 'uuidv7'
import {
  board,
  integrationChannelBinding,
  integrationConnection,
  member,
  normalizeSlackSettings,
  verification,
} from '../../../../db/schemas'
import { encryptCredentials } from '../../../../lib/integrations/crypto'
import {
  getSlackAppConfig,
  invalidateSlackChannelCache,
  listSlackWorkspaceChannels,
  pickDefaultPublicChannel,
  slackApi,
} from '../../../../lib/integrations/slack-client'

const OAUTH_STATE_COOKIE = 'feedlog_slack_oauth_state'

function verifyBrowserStateBinding(cookieHash: string | undefined, stateToken: string): boolean {
  if (!cookieHash || !stateToken) return false
  const expected = crypto.createHash('sha256').update(stateToken).digest('base64url')
  const a = Buffer.from(cookieHash, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

interface OAuthStatePayload {
  orgId: string
  orgSlug: string
  userId: string
  returnOrigin: string
  localePrefix?: string
}

function buildReturnUrl(state: OAuthStatePayload | null, path: string, query?: Record<string, string>) {
  const origin = state?.returnOrigin || (process.env.BETTER_AUTH_URL || '').replace(/\/+$/, '') || ''
  const prefix = state?.localePrefix || ''
  const qs = query ? `?${new URLSearchParams(query).toString()}` : ''
  return `${origin}${prefix}${path}${qs}`
}

export default defineEventHandler(async (event) => {
  const reqUrl = getRequestURL(event)
  const cfg = getSlackAppConfig(reqUrl.origin)
  const query = getQuery(event)

  const stateToken = typeof query.state === 'string' ? query.state.trim() : ''
  const stateCookie = getCookie(event, OAUTH_STATE_COOKIE)
  deleteCookie(event, OAUTH_STATE_COOKIE, { path: '/api/integrations/slack/oauth' })

  if (!verifyBrowserStateBinding(stateCookie, stateToken)) {
    return await sendRedirect(event, buildReturnUrl(null, '/dashboard/integrations', { slack_error: 'invalid_state' }), 302)
  }

  const db = useDB()

  let statePayload: OAuthStatePayload | null = null
  if (stateToken) {
    const [consumed] = await db
      .delete(verification)
      .where(and(
        eq(verification.identifier, `slack-oauth:${stateToken}`),
        gt(verification.expiresAt, new Date()),
      ))
      .returning({ value: verification.value })

    if (consumed?.value) {
      try {
        statePayload = JSON.parse(consumed.value) as OAuthStatePayload
      } catch {
        statePayload = null
      }
    }
  }

  if (!statePayload) {
    return await sendRedirect(event, buildReturnUrl(null, '/dashboard/integrations', { slack_error: 'invalid_state' }), 302)
  }

  // Re-verify the initiating user is still an active owner/manager of the target org
  const [initiator] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(
      eq(member.organizationId, statePayload.orgId),
      eq(member.userId, statePayload.userId),
      isNull(member.suspendedAt),
    ))
    .limit(1)
  const initiatorRoles = (initiator?.role || '').split(',').map(r => r.trim())
  if (!initiator || (!initiatorRoles.includes('owner') && !initiatorRoles.includes('manager'))) {
    return await sendRedirect(event, buildReturnUrl(statePayload, '/dashboard/integrations', { slack_error: 'forbidden' }), 302)
  }

  if (query.error) {
    return await sendRedirect(
      event,
      buildReturnUrl(statePayload, '/dashboard/integrations', { slack_error: String(query.error) }),
      302,
    )
  }

  const code = typeof query.code === 'string' ? query.code.trim() : ''
  if (!code) {
    return await sendRedirect(event, buildReturnUrl(statePayload, '/dashboard/integrations', { slack_error: 'missing_code' }), 302)
  }

  const redirectUri = `${cfg.publicBaseUrl}/api/integrations/slack/oauth/callback`
  const tokenRes = await slackApi<{
    access_token?: string
    bot_user_id?: string
    scope?: string
    team?: { id?: string; name?: string }
  }>('oauth.v2.access', '', {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    redirect_uri: redirectUri,
  }, 'form')

  if (!tokenRes.ok || !tokenRes.access_token || !tokenRes.team?.id) {
    return await sendRedirect(
      event,
      buildReturnUrl(statePayload, '/dashboard/integrations', { slack_error: tokenRes.error || 'oauth_failed' }),
      302,
    )
  }

  const teamId = tokenRes.team.id
  const teamName = tokenRes.team.name || 'Slack Workspace'
  const botToken = tokenRes.access_token
  const botUserId = tokenRes.bot_user_id || null

  // Guard against cross-org workspace hijacking
  const [otherOrgConn] = await db
    .select({ id: integrationConnection.id })
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.externalAccountId, teamId),
      ne(integrationConnection.orgId, statePayload.orgId),
      inArray(integrationConnection.status, ['active', 'error']),
    ))
    .limit(1)

  if (otherOrgConn) {
    return await sendRedirect(
      event,
      buildReturnUrl(statePayload, '/dashboard/integrations', { slack_error: 'workspace_in_use' }),
      302,
    )
  }

  const [existing] = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.orgId, statePayload.orgId),
      eq(integrationConnection.provider, 'slack'),
      eq(integrationConnection.externalAccountId, teamId),
    ))
    .limit(1)

  // Fetch only the first page (up to 200 channels) during OAuth callback to keep connection latency well under 10s.
  // Full multi-page listing is loaded & cached when opening the workspace detail page.
  const channelListRes = await listSlackWorkspaceChannels(botToken, { maxPages: 1 })
  const channels = channelListRes.channels
  const existingSettings = normalizeSlackSettings(existing?.settings)

  const defaultCh = pickDefaultPublicChannel(
    channels,
    existingSettings.changelogNotifyChannelIds[0] ?? existingSettings.feedbackNotifyChannelIds[0] ?? null,
  )
  if (defaultCh && !defaultCh.isPrivate && !defaultCh.isMember) {
    const joinRes = await slackApi('conversations.join', botToken, { channel: defaultCh.id })
    if (joinRes.ok) defaultCh.isMember = true
  }

  // Pick default board if none selected yet
  let defaultBoardId = existingSettings.fbDefaultBoardId
  if (!defaultBoardId) {
    const [firstBoard] = await db
      .select({ id: board.id })
      .from(board)
      .where(eq(board.orgId, statePayload.orgId))
      .orderBy(asc(board.position), asc(board.createdAt))
      .limit(1)
    defaultBoardId = firstBoard?.id ?? null
  }

  const byId = new Map(channels.map(c => [c.id, c]))
  // Do NOT auto-bind feedbackNotifyChannelIds on initial connect so internal all-channel feedback
  // never accidentally posts to #general; admin selects product/triage channels explicitly.
  const feedbackNotifyChannelIds = existing
    ? existingSettings.feedbackNotifyChannelIds
    : []
  const changelogNotifyChannelIds = existing
    ? existingSettings.changelogNotifyChannelIds
    : (defaultCh ? [defaultCh.id] : [])

  const selectedNotifyIds = [...new Set([...feedbackNotifyChannelIds, ...changelogNotifyChannelIds])]
  const notifyChannelMeta = { ...existingSettings.notifyChannelMeta }
  const unreadyNotifyChannelIds: string[] = []
  for (const chId of selectedNotifyIds) {
    const live = byId.get(chId)
    if (live) {
      notifyChannelMeta[chId] = {
        name: live.name,
        isPrivate: live.isPrivate,
        isExtShared: live.isExtShared,
      }
      if (live.isPrivate && !live.isMember) unreadyNotifyChannelIds.push(chId)
    } else if (existingSettings.unreadyNotifyChannelIds.includes(chId)) {
      unreadyNotifyChannelIds.push(chId)
    }
  }

  const mergedSettings = {
    aiReplyEnabled: existing ? existingSettings.aiReplyEnabled : true,
    fbShortcutEnabled: existingSettings.fbShortcutEnabled,
    fbDefaultBoardId: defaultBoardId,
    fbDoneLoopEnabled: existingSettings.fbDoneLoopEnabled,
    feedbackNotifyChannelIds,
    changelogNotifyChannelIds,
    unreadyNotifyChannelIds,
    notifyChannelMeta,
    notifyEvents: {
      feedbackNewPost: existingSettings.notifyEvents.feedbackNewPost,
      changelogPublished: existingSettings.notifyEvents.changelogPublished,
    },
  }

  const encrypted = encryptCredentials({ botToken })
  let connectionId = existing?.id ?? uuidv7()

  if (existing) {
    await db
      .update(integrationConnection)
      .set({
        externalAccountName: teamName,
        botExternalId: botUserId,
        credentialsEncrypted: encrypted,
        scopes: tokenRes.scope || existing.scopes,
        status: 'active',
        statusReason: null,
        settings: mergedSettings,
        installedByUserId: statePayload.userId,
        updatedAt: new Date(),
      })
      .where(eq(integrationConnection.id, existing.id))
    connectionId = existing.id
  } else {
    await db.insert(integrationConnection).values({
      id: connectionId,
      orgId: statePayload.orgId,
      provider: 'slack',
      externalAccountId: teamId,
      externalAccountName: teamName,
      botExternalId: botUserId,
      credentialsEncrypted: encrypted,
      scopes: tokenRes.scope || null,
      status: 'active',
      statusReason: null,
      settings: mergedSettings,
      installedByUserId: statePayload.userId,
    })
  }

  // Auto-mount the single safe internal public channel to Inbox in `@FeedLog` mention mode
  // if no bindings exist yet (avoids flooding Inbox with internal chatter on day 1).
  const existingBindings = await db
    .select({ id: integrationChannelBinding.id })
    .from(integrationChannelBinding)
    .where(eq(integrationChannelBinding.connectionId, connectionId))
    .limit(1)

  if (!existingBindings.length && defaultCh) {
    await db
      .insert(integrationChannelBinding)
      .values({
        id: uuidv7(),
        connectionId,
        orgId: statePayload.orgId,
        provider: 'slack',
        externalChannelId: defaultCh.id,
        externalChannelName: defaultCh.name,
        channelType: defaultCh.channelType,
        isReady: !defaultCh.isPrivate || defaultCh.isMember,
        triggerMode: 'mention',
        enabled: true,
      })
      .onConflictDoNothing()
  }

  invalidateSlackChannelCache(connectionId)

  return await sendRedirect(
    event,
    buildReturnUrl(statePayload, `/dashboard/integrations/slack/${connectionId}`, { connected: '1' }),
    302,
  )
})
