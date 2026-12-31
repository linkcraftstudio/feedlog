import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { integrationChannelBinding, integrationConnection } from '../../../../db/schemas'
import { decryptCredentials } from '../../../../lib/integrations/crypto'
import { invalidateSlackChannelCache, slackApi } from '../../../../lib/integrations/slack-client'

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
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

  // Best-effort revoke at Slack; never block disconnecting if token already expired
  try {
    if (conn.credentialsEncrypted) {
      const creds = decryptCredentials<{ botToken?: string }>(conn.credentialsEncrypted)
      if (creds.botToken) {
        await slackApi('auth.revoke', creds.botToken)
      }
    }
  } catch {
    // Ignore revoke errors
  }

  // Soft-revoke: clear channel bindings & encrypted credentials while preserving connection ID,
  // so reconnecting the same Slack workspace seamlessly restores historical conversations and
  // post_external_link status loop-back without breaking foreign keys.
  await db.transaction(async (tx) => {
    await tx
      .delete(integrationChannelBinding)
      .where(eq(integrationChannelBinding.connectionId, conn.id))
    await tx
      .update(integrationConnection)
      .set({
        status: 'revoked',
        statusReason: 'disconnected_by_admin',
        credentialsEncrypted: '',
        updatedAt: new Date(),
      })
      .where(eq(integrationConnection.id, conn.id))
  })

  invalidateSlackChannelCache(conn.id)

  return { ok: true }
})
