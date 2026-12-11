import { contentTransaction } from '#layers/feedlog/server/services/content-context'
import { getArticleLocales } from '#layers/feedlog/server/services/help-center'

export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const id = getRouterParam(event, 'id')!
  return contentTransaction(event, orgId, session.user.id, context => getArticleLocales(context, id))
})
