import { boardOverview } from '../../services/boards'
import { isActiveTeamRole } from '#layers/feedlog/shared/utils/feedback-visibility'
import { resolveReadTranslationContext } from '../../utils/read-translation'
import { parseStatusParam } from '#layers/feedlog/shared/types/post'

export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const query = getQuery(event)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const role = await getOrgMemberRole(session, orgId)
  const isStaff = isActiveTeamRole(role)
  // Counts match the portal feed for each viewer: public-only for guests,
  // public + own private for signed-in customers, all posts for active staff.
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true, isMember: isStaff })
  return boardOverview(
    { db: useDB(), orgId },
    parseStatusParam(query.status),
    { locale, translate, viewerScope: { userId: session?.user.id, isTeamMember: isStaff } },
  )
})
