import { and, asc, eq, inArray } from 'drizzle-orm'
import { integrationChannelBinding, integrationConnection, normalizeSlackSettings } from '../../../db/schemas'
import { isSlackConfigured } from '../../../lib/integrations/slack-client'

export default defineEventHandler(async (event) => {
  const { orgId, role } = await requireOrgMember(event)
  const roles = (role || '').split(',').map((r: string) => r.trim())
  const canManage = roles.includes('owner') || roles.includes('manager')

  const db = useDB()
  const connections = await db
    .select({
      id: integrationConnection.id,
      provider: integrationConnection.provider,
      externalAccountId: integrationConnection.externalAccountId,
      externalAccountName: integrationConnection.externalAccountName,
      status: integrationConnection.status,
      statusReason: integrationConnection.statusReason,
      settings: integrationConnection.settings,
      createdAt: integrationConnection.createdAt,
    })
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.orgId, orgId),
      eq(integrationConnection.provider, 'slack'),
      inArray(integrationConnection.status, ['active', 'error']),
    ))
    .orderBy(asc(integrationConnection.createdAt))

  const bindings = connections.length
    ? await db
        .select({
          connectionId: integrationChannelBinding.connectionId,
          enabled: integrationChannelBinding.enabled,
          isReady: integrationChannelBinding.isReady,
        })
        .from(integrationChannelBinding)
        .where(eq(integrationChannelBinding.orgId, orgId))
    : []

  const byConn = new Map<string, { activeCount: number; hasChannelWarning: boolean }>()
  for (const b of bindings) {
    const entry = byConn.get(b.connectionId) ?? { activeCount: 0, hasChannelWarning: false }
    if (b.enabled) {
      entry.activeCount += 1
      if (!b.isReady) entry.hasChannelWarning = true
    }
    byConn.set(b.connectionId, entry)
  }

  return {
    canManage,
    slackConfigured: isSlackConfigured(),
    slackWorkspaces: connections.map((c) => {
      const stats = byConn.get(c.id) ?? { activeCount: 0, hasChannelWarning: false }
      const settings = normalizeSlackSettings(c.settings)
      const activeNotifyIds = new Set([
        ...(settings.notifyEvents.feedbackNewPost ? settings.feedbackNotifyChannelIds : []),
        ...(settings.notifyEvents.changelogPublished ? settings.changelogNotifyChannelIds : []),
      ])
      const notifyWarning = settings.unreadyNotifyChannelIds.some(id => activeNotifyIds.has(id))
      return {
        id: c.id,
        teamId: c.externalAccountId,
        teamName: c.externalAccountName,
        status: c.status,
        statusReason: c.statusReason,
        hasWarning: c.status === 'error' || stats.hasChannelWarning || notifyWarning,
        activeInboxChannelsCount: stats.activeCount,
        connectedAt: c.createdAt.toISOString(),
      }
    }),
  }
})
