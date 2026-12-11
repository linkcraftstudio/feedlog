import { getPublicCollection } from '#layers/feedlog/server/services/help-center-queries'

export default defineEventHandler(async (event) => {
  const orgId = await requireHelpCenterOrg(event)
  const id = getRouterParam(event, 'id')!
  const query = getQuery(event)
  const locale = typeof query.locale === 'string' ? query.locale : undefined

  return getPublicCollection({ db: useDB(), orgId }, id, locale)
})
