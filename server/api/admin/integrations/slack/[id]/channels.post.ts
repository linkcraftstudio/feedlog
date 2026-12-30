import { and, eq, inArray, ne } from 'drizzle-orm'
import { z } from 'zod'
import { uuidv7 } from 'uuidv7'
import {
  integrationChannelBinding,
  integrationConnection,
  normalizeSlackSettings,
} from '../../../../../db/schemas'
import { slackChannelActionSchema } from '../../../../../../shared/schemas/integration'
import { decryptCredentials } from '../../../../../lib/integrations/crypto'
import { invalidateSlackChannelCache, slackApi, toChannelType } from '../../../../../lib/integrations/slack-client'

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const id = getRouterParam(event, 'id') || ''
  if (!z.uuid().safeParse(id).success) {
    throw createError({ statusCode: 400, message: 'Invalid connection id' })
  }

  const body = await readValidatedBody(event, slackChannelActionSchema.parse)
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

  let botToken = ''
  try {
    botToken = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted).botToken || ''
  } catch {
    botToken = ''
  }

  if (body.action === 'remove') {
    await db
      .delete(integrationChannelBinding)
      .where(and(
        eq(integrationChannelBinding.connectionId, conn.id),
        eq(integrationChannelBinding.externalChannelId, body.channelId),
      ))
    return { ok: true }
  }

  if (body.action === 'update') {
    if (body.enabled === true) {
      const [otherBinding] = await db
        .select({ id: integrationChannelBinding.id })
        .from(integrationChannelBinding)
        .where(and(
          eq(integrationChannelBinding.provider, 'slack'),
          eq(integrationChannelBinding.externalChannelId, body.channelId),
          eq(integrationChannelBinding.enabled, true),
          ne(integrationChannelBinding.orgId, orgId),
        ))
        .limit(1)
      if (otherBinding) {
        throw createError({
          statusCode: 409,
          message: 'This Slack channel is already connected to another FeedLog organization.',
        })
      }
    }

    let updated: typeof integrationChannelBinding.$inferSelect | undefined
    try {
      const rows = await db
        .update(integrationChannelBinding)
        .set({
          ...(body.triggerMode !== undefined ? { triggerMode: body.triggerMode } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          updatedAt: new Date(),
        })
        .where(and(
          eq(integrationChannelBinding.connectionId, conn.id),
          eq(integrationChannelBinding.externalChannelId, body.channelId),
        ))
        .returning()
      updated = rows[0]
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw createError({
          statusCode: 409,
          message: 'This Slack channel is already connected to another FeedLog organization.',
        })
      }
      throw err
    }

    if (!updated) {
      throw createError({ statusCode: 404, message: 'Channel binding not found' })
    }
    return {
      ok: true,
      channel: {
        id: updated.id,
        channelId: updated.externalChannelId,
        channelName: updated.externalChannelName,
        channelType: updated.channelType,
        isReady: updated.isReady,
        triggerMode: updated.triggerMode,
        enabled: updated.enabled,
      },
    }
  }

  // `add` or `recheck`: verify live channel state from Slack API (never trust client-supplied channelType)
  if (!botToken) {
    throw createError({ statusCode: 409, message: 'Slack workspace credentials are unavailable; please reconnect.' })
  }

  let channelName = body.channelId
  let channelType: 'public' | 'private' | 'shared_external' = 'private'
  let isReady = false

  const infoRes = await slackApi<{
    channel?: { id?: string; name?: string; is_private?: boolean; is_member?: boolean; is_ext_shared?: boolean }
  }>('conversations.info', botToken, { channel: body.channelId }, 'query')

  if (infoRes.ok && infoRes.channel) {
    channelName = infoRes.channel.name || body.channelId
    const isPrivate = Boolean(infoRes.channel.is_private)
    channelType = toChannelType(infoRes.channel)
    let isMember = Boolean(infoRes.channel.is_member)
    if (!isPrivate && !isMember) {
      const joinRes = await slackApi('conversations.join', botToken, { channel: body.channelId })
      if (joinRes.ok) isMember = true
    }
    isReady = !isPrivate || isMember
  } else if (infoRes.error === 'channel_not_found' || infoRes.error === 'not_in_channel') {
    // Private channels before `/invite @FeedLog` return channel_not_found/not_in_channel to conversations.info
    channelType = 'private'
    isReady = false
    channelName = body.action === 'add' && body.channelName?.trim()
      ? body.channelName.trim().slice(0, 80)
      : body.channelId
  } else {
    throw createError({
      statusCode: 502,
      message: `Unable to verify Slack channel (${infoRes.error || 'slack_api_error'})`,
    })
  }

  invalidateSlackChannelCache(conn.id)

  if (body.action === 'recheck') {
    await db
      .update(integrationChannelBinding)
      .set({ isReady, updatedAt: new Date() })
      .where(and(
        eq(integrationChannelBinding.connectionId, conn.id),
        eq(integrationChannelBinding.externalChannelId, body.channelId),
      ))

    const settings = normalizeSlackSettings(conn.settings)
    const isNotifyChannel = settings.feedbackNotifyChannelIds.includes(body.channelId)
      || settings.changelogNotifyChannelIds.includes(body.channelId)
    if (isNotifyChannel) {
      const nextUnready = isReady
        ? settings.unreadyNotifyChannelIds.filter(id => id !== body.channelId)
        : [...new Set([...settings.unreadyNotifyChannelIds, body.channelId])]
      await db
        .update(integrationConnection)
        .set({ settings: { ...settings, unreadyNotifyChannelIds: nextUnready }, updatedAt: new Date() })
        .where(eq(integrationConnection.id, conn.id))
    }

    return { ok: true, isReady }
  }

  // action === 'add': guard against another FeedLog org already binding the same Slack Connect channel
  const [otherBinding] = await db
    .select({ id: integrationChannelBinding.id })
    .from(integrationChannelBinding)
    .where(and(
      eq(integrationChannelBinding.provider, 'slack'),
      eq(integrationChannelBinding.externalChannelId, body.channelId),
      eq(integrationChannelBinding.enabled, true),
      ne(integrationChannelBinding.orgId, orgId),
    ))
    .limit(1)
  if (otherBinding) {
    throw createError({
      statusCode: 409,
      message: 'This Slack channel is already connected to another FeedLog organization.',
    })
  }

  let saved: typeof integrationChannelBinding.$inferSelect | undefined
  try {
    const rows = await db
      .insert(integrationChannelBinding)
      .values({
        id: uuidv7(),
        connectionId: conn.id,
        orgId,
        provider: 'slack',
        externalChannelId: body.channelId,
        externalChannelName: channelName,
        channelType,
        isReady,
        triggerMode: body.triggerMode,
        enabled: true,
      })
      .onConflictDoUpdate({
        target: [integrationChannelBinding.connectionId, integrationChannelBinding.externalChannelId],
        set: {
          externalChannelName: channelName,
          channelType,
          isReady,
          triggerMode: body.triggerMode,
          enabled: true,
          updatedAt: new Date(),
        },
      })
      .returning()
    saved = rows[0]
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      throw createError({
        statusCode: 409,
        message: 'This Slack channel is already connected to another FeedLog organization.',
      })
    }
    throw err
  }

  return {
    ok: true,
    channel: {
      id: saved!.id,
      channelId: saved!.externalChannelId,
      channelName: saved!.externalChannelName,
      channelType: saved!.channelType,
      isReady: saved!.isReady,
      triggerMode: saved!.triggerMode,
      enabled: saved!.enabled,
    },
  }
})
