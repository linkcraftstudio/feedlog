import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { integrationConnection, normalizeSlackSettings } from '../../../../db/schemas'
import { updateSlackSettingsSchema } from '../../../../../shared/schemas/integration'
import { decryptCredentials } from '../../../../lib/integrations/crypto'
import { classifySlackError, slackApi } from '../../../../lib/integrations/slack-client'

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const id = getRouterParam(event, 'id') || ''
  if (!z.uuid().safeParse(id).success) {
    throw createError({ statusCode: 400, message: 'Invalid connection id' })
  }

  const body = await readValidatedBody(event, updateSlackSettingsSchema.parse)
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

  const current = normalizeSlackSettings(conn.settings)
  const prevNotifySet = new Set([
    ...current.feedbackNotifyChannelIds,
    ...current.changelogNotifyChannelIds,
  ])

  const next = {
    ...current,
    ...(body.aiReplyEnabled !== undefined ? { aiReplyEnabled: body.aiReplyEnabled } : {}),
    ...(body.fbShortcutEnabled !== undefined ? { fbShortcutEnabled: body.fbShortcutEnabled } : {}),
    ...(body.fbDefaultBoardId !== undefined ? { fbDefaultBoardId: body.fbDefaultBoardId } : {}),
    ...(body.fbDoneLoopEnabled !== undefined ? { fbDoneLoopEnabled: body.fbDoneLoopEnabled } : {}),
    ...(body.feedbackNotifyChannelIds !== undefined
      ? { feedbackNotifyChannelIds: [...new Set(body.feedbackNotifyChannelIds.map(c => c.trim()).filter(Boolean))] }
      : {}),
    ...(body.changelogNotifyChannelIds !== undefined
      ? { changelogNotifyChannelIds: [...new Set(body.changelogNotifyChannelIds.map(c => c.trim()).filter(Boolean))] }
      : {}),
    notifyEvents: {
      ...current.notifyEvents,
      ...(body.notifyEvents ?? {}),
    },
  }

  if (body.feedbackNotifyChannelIds !== undefined || body.changelogNotifyChannelIds !== undefined) {
    const allSelected = new Set([
      ...next.feedbackNotifyChannelIds,
      ...next.changelogNotifyChannelIds,
    ])
    const unreadySet = new Set(next.unreadyNotifyChannelIds.filter(chId => allSelected.has(chId)))
    const nextMeta = Object.fromEntries(
      Object.entries(next.notifyChannelMeta).filter(([chId]) => allSelected.has(chId)),
    )

    // Inspect newly added channels (or previously unready ones) and auto-join public channels
    const toInspect = [...allSelected].filter(chId => !prevNotifySet.has(chId) || unreadySet.has(chId) || !nextMeta[chId])
    if (toInspect.length) {
      let botToken = ''
      try {
        botToken = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted).botToken || ''
      } catch {
        botToken = ''
      }

      if (botToken) {
        for (const chId of toInspect) {
          const infoRes = await slackApi<{
            channel?: { name?: string; is_private?: boolean; is_member?: boolean; is_ext_shared?: boolean }
          }>('conversations.info', botToken, { channel: chId }, 'query')

          if (infoRes.ok && infoRes.channel) {
            const isPrivate = Boolean(infoRes.channel.is_private)
            let isMember = Boolean(infoRes.channel.is_member)
            if (!isPrivate && !isMember) {
              const joinRes = await slackApi('conversations.join', botToken, { channel: chId })
              if (joinRes.ok) isMember = true
            }
            nextMeta[chId] = {
              name: infoRes.channel.name || nextMeta[chId]?.name || chId,
              isPrivate,
              isExtShared: Boolean(infoRes.channel.is_ext_shared),
            }
            if (!isPrivate || isMember) unreadySet.delete(chId)
            else unreadySet.add(chId)
          } else if (classifySlackError(infoRes.error) === 'channel_error') {
            unreadySet.add(chId)
          }
        }
      }
    }

    next.notifyChannelMeta = nextMeta
    next.unreadyNotifyChannelIds = [...unreadySet]
  }

  await db
    .update(integrationConnection)
    .set({ settings: next, updatedAt: new Date() })
    .where(eq(integrationConnection.id, conn.id))

  return { ok: true, settings: next }
})
