import { listCommentThreads } from '#layers/feedlog/server/services/comment-threads'
import { parseUuidIdsParam, resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'

export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const postId = getRouterParam(event, 'postId')!
  const query = getQuery(event)

  const parentId = query.parentId as string | undefined
  const cursor = query.cursor as string | undefined
  const limit = Math.min(Number(query.limit) || 10, 100)
  const sort = (query.sort as string) || 'oldest'
  const withChildren = query.withChildren === 'true'
  const childrenLimit = Math.min(Number(query.childrenLimit) || 5, 20)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const ids = parseUuidIdsParam(query.ids, 20)
  const role = await getOrgMemberRole(session, orgId)
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true, isMember: Boolean(role) })

  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return listCommentThreads({ db: useDB(), orgId }, postId, { parentId, cursor, limit, sort, withChildren, childrenLimit, locale, ids, translate }, session?.user.id, role)
})
