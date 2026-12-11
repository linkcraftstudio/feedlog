import { contentTransaction } from '#layers/feedlog/server/services/content-context'
import { unpublishChangelog } from '#layers/feedlog/server/services/changelogs'

export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const id = getRouterParam(event, 'id')!
  return contentTransaction(event, orgId, session.user.id, context => unpublishChangelog(context, id))
})
