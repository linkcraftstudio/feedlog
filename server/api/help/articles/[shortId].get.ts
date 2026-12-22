import { getPublicArticle } from '#layers/feedlog/server/services/help-center-queries'

export default defineEventHandler(async (event) => {
  const orgId = await requireHelpCenterOrg(event)
  const shortId = getRouterParam(event, 'shortId')!.split('-')[0]!
  const query = getQuery(event)
  const queryLocale = typeof query.locale === 'string' && query.locale.trim() ? query.locale.trim() : undefined
  const headerLocale = getHeader(event, 'x-feedlog-locale')?.trim() || undefined
  const locale = queryLocale ?? headerLocale

  return getPublicArticle({ db: useDB(), orgId }, shortId, locale)
})
