import { listPublicFeedback } from '#layers/feedlog/server/services/feedback-web-queries'
import { parseUuidIdsParam, resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'
import { parseStatusParam } from '#layers/feedlog/shared/types/post'
import { isActiveTeamRole } from '#layers/feedlog/shared/utils/feedback-visibility'

export default defineEventHandler(async (event): Promise<CursorPaginatedList<PostListItem>> => {
  const session = await getUserSession(event)
  const query = getQuery(event)

  const boardId = query.boardId as string | undefined
  // `status` takes one name or a comma-separated list, so the board can ask for
  // "everything still live" in one round trip. Unknown names are dropped.
  const statuses = parseStatusParam(query.status)
  const sort = (query.sort as string) || 'createdAt'
  const order = (query.order as string) || 'desc'
  const cursor = query.cursor as string | undefined
  const pageSize = Math.min(Number(query.pageSize) || 10, 100)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const ids = parseUuidIdsParam(query.ids, 20)

  const orgId = event.context.orgId!
  const isStaff = isActiveTeamRole(await getOrgMemberRole(session, orgId))
  const publicOnly = query.publicOnly === '1' || query.publicOnly === 'true'
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true, isMember: isStaff })

  return listPublicFeedback(
    { db: useDB(), orgId },
    { boardId, status: statuses, sort, order, cursor, pageSize, locale, ids, translate, publicOnly, isTeamMember: isStaff },
    session?.user.id,
  )
})
