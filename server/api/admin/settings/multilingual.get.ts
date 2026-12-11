import { eq } from 'drizzle-orm'
import { organization } from '#layers/feedlog/server/db/schemas'
import { resolveBranding } from '#layers/feedlog/shared/utils/branding'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'

// GET /api/admin/settings/multilingual — read workspace multilingual config and branding.
export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const db = useDB()

  const [org] = await db
    .select({ id: organization.id, slug: organization.slug, metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1)

  if (!org) {
    throw createError({ statusCode: 404, message: 'Organization not found' })
  }

  return {
    multilingual: resolveMultilingual(org.metadata),
    branding: resolveBranding(org.metadata),
  }
})
