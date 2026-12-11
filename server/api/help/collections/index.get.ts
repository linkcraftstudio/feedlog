import { listPublicCollections } from '#layers/feedlog/server/services/help-center-queries'

export default defineEventHandler(async (event) => {
  const orgId = await requireHelpCenterOrg(event)
  const query = getQuery(event)
  const locale = typeof query.locale === 'string' ? query.locale : undefined

  return listPublicCollections({ db: useDB(), orgId }, locale)
})
