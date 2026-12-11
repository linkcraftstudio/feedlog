import { eq } from 'drizzle-orm'
import { z } from 'zod/v4'
import { organization } from '#layers/feedlog/server/db/schemas'
import {
  mergeMultilingualMetadata,
  multilingualConfigSchema,
  resolveMultilingual,
} from '#layers/feedlog/shared/utils/multilingual'
import { invalidateOrgInfo } from '#layers/feedlog/server/utils/org-cache'

const updateMultilingualBodySchema = z.object({
  multilingual: multilingualConfigSchema,
})

// PATCH /api/admin/settings/multilingual — update org multilingual settings.
export default defineEventHandler(async (event) => {
  const { orgId, session } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const parsed = updateMultilingualBodySchema.safeParse(await readBody(event).catch(() => null))
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      message: parsed.error.issues[0]?.message || 'Invalid multilingual settings',
    })
  }

  const db = useDB()
  const { multilingual } = parsed.data
  let orgSlug = ''
  let resolvedMultilingual = resolveMultilingual(null)

  await db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organization.id, slug: organization.slug, metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .for('update')
      .limit(1)

    if (!org) {
      throw createError({ statusCode: 404, message: 'Organization not found' })
    }

    orgSlug = org.slug
    const merged = mergeMultilingualMetadata(org.metadata, multilingual)
    await tx.update(organization)
      .set({ metadata: JSON.stringify(merged) })
      .where(eq(organization.id, orgId))
    resolvedMultilingual = resolveMultilingual(merged)
  })

  if (orgSlug) {
    await invalidateOrgInfo(orgSlug)
  }

  publishDomainEvent(event, createDomainEvent({
    name: 'multilingual.settings-updated',
    orgId,
    userId: session.user.id,
    data: {
      defaultLocale: resolvedMultilingual.defaultLocale,
      supportedCount: resolvedMultilingual.supportedLocales.length,
      supportedLocales: resolvedMultilingual.supportedLocales.join(','),
    },
  }))

  return {
    multilingual: resolvedMultilingual,
  }
})
