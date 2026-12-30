import { and, asc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import {
  board,
  integrationChannelBinding,
  integrationConnection,
  normalizeSlackSettings,
} from '../../../../db/schemas'
import { decryptCredentials } from '../../../../lib/integrations/crypto'
import { classifySlackError, getCachedSlackWorkspaceChannels, type SlackChannelSummary } from '../../../../lib/integrations/slack-client'

export default defineEventHandler(async (event) => {
  const { orgId, role } = await requireOrgMember(event)
  const roles = (role || '').split(',').map((r: string) => r.trim())
  const canManage = roles.includes('owner') || roles.includes('manager')

  const id = getRouterParam(event, 'id') || ''
  if (!z.uuid().safeParse(id).success) {
    throw createError({ statusCode: 400, message: 'Invalid connection id' })
  }

  const db = useDB()
  const [conn] = await db
    .select()
    .from(integrationConnection)
    .where(and(
      eq(integrationConnection.id, id),
      eq(integrationConnection.orgId, orgId),
      eq(integrationConnection.provider, 'slack'),
      inArray(integrationConnection.status, ['active', 'error']),
    ))
    .limit(1)

  if (!conn) {
    throw createError({ statusCode: 404, message: 'Slack workspace connection not found' })
  }

  const bindings = await db
    .select()
    .from(integrationChannelBinding)
    .where(eq(integrationChannelBinding.connectionId, conn.id))
    .orderBy(asc(integrationChannelBinding.createdAt))

  const orgBoards = await db
    .select({ id: board.id, name: board.name })
    .from(board)
    .where(eq(board.orgId, orgId))
    .orderBy(asc(board.position), asc(board.createdAt))

  let availableChannels: SlackChannelSummary[] = []
  let status = conn.status
  let statusReason = conn.statusReason
  const settings = normalizeSlackSettings(conn.settings)

  const forceRefresh = getQuery(event).refresh === '1'
  try {
    const creds = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted)
    if (creds.botToken) {
      const res = await getCachedSlackWorkspaceChannels(conn.id, creds.botToken, { forceRefresh })
      if (res.ok) {
        availableChannels = res.channels
        if (
          status === 'error'
          && statusReason
          && !statusReason.startsWith('missing_scope')
          && statusReason !== 'app_uninstalled'
          && statusReason !== 'tokens_revoked'
          && classifySlackError(statusReason) === 'auth_error'
        ) {
          status = 'active'
          statusReason = null
          await db
            .update(integrationConnection)
            .set({ status: 'active', statusReason: null, updatedAt: new Date() })
            .where(eq(integrationConnection.id, conn.id))
        }
        // Sync live membership & channel names onto existing bindings
        const byId = new Map(availableChannels.map(c => [c.id, c]))
        for (const b of bindings) {
          const live = byId.get(b.externalChannelId)
          if (live) {
            const nextReady = !live.isPrivate || live.isMember
            if (b.isReady !== nextReady || b.externalChannelName !== live.name || b.channelType !== live.channelType) {
              b.isReady = nextReady
              b.externalChannelName = live.name
              b.channelType = live.channelType
              await db
                .update(integrationChannelBinding)
                .set({
                  externalChannelName: live.name,
                  channelType: live.channelType,
                  isReady: nextReady,
                  updatedAt: new Date(),
                })
                .where(eq(integrationChannelBinding.id, b.id))
            }
          }
        }
        const selectedNotifyIds = [...new Set([
          ...settings.feedbackNotifyChannelIds,
          ...settings.changelogNotifyChannelIds,
        ])]
        if (selectedNotifyIds.length) {
          const nextMeta = { ...settings.notifyChannelMeta }
          const nextUnready: string[] = []
          for (const chId of selectedNotifyIds) {
            const live = byId.get(chId)
            if (live) {
              nextMeta[chId] = {
                name: live.name,
                isPrivate: live.isPrivate,
                isExtShared: live.isExtShared,
              }
              if (live.isPrivate && !live.isMember) nextUnready.push(chId)
            } else {
              nextUnready.push(chId)
            }
          }
          const unreadyChanged = nextUnready.length !== settings.unreadyNotifyChannelIds.length
            || nextUnready.some((id, i) => settings.unreadyNotifyChannelIds[i] !== id)
          const metaChanged = JSON.stringify(nextMeta) !== JSON.stringify(settings.notifyChannelMeta)
          settings.notifyChannelMeta = nextMeta
          settings.unreadyNotifyChannelIds = nextUnready
          if (unreadyChanged || metaChanged) {
            await db
              .update(integrationConnection)
              .set({ settings, updatedAt: new Date() })
              .where(eq(integrationConnection.id, conn.id))
          }
        }
      } else if (classifySlackError(res.error) === 'auth_error') {
        status = 'error'
        statusReason = res.error || 'invalid_auth'
        await db
          .update(integrationConnection)
          .set({ status: 'error', statusReason, updatedAt: new Date() })
          .where(eq(integrationConnection.id, conn.id))
      }
    }
  } catch {
    // Keep cached DB state if Slack API is temporarily unreachable
  }

  return {
    canManage,
    workspace: {
      id: conn.id,
      teamId: conn.externalAccountId,
      teamName: conn.externalAccountName,
      botUserId: conn.botExternalId,
      status,
      statusReason,
      connectedAt: conn.createdAt.toISOString(),
      settings,
    },
    inboxChannels: bindings.map(b => ({
      id: b.id,
      channelId: b.externalChannelId,
      channelName: b.externalChannelName,
      channelType: b.channelType,
      isReady: b.isReady,
      triggerMode: b.triggerMode,
      enabled: b.enabled,
    })),
    // Only managers/owners may view the full workspace channel directory (including private channels).
    availableChannels: canManage ? availableChannels : [],
    boards: orgBoards,
  }
})
