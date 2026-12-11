import { contentTransaction } from '#layers/feedlog/server/services/content-context'
import { getChangelogLocales } from '#layers/feedlog/server/services/changelogs'

export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const id = getRouterParam(event, 'id')!
  return contentTransaction(event, orgId, session.user.id, context => getChangelogLocales(context, id))
})
