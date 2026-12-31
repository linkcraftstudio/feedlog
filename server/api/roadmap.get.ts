import { getRoadmap } from '#layers/feedlog/server/services/feedback-web-queries'
import { resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'
import { isActiveTeamRole } from '#layers/feedlog/shared/utils/feedback-visibility'

export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const query = getQuery(event)
  const boardId = query.boardId as string | undefined
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const isStaff = isActiveTeamRole(await getOrgMemberRole(session, orgId))

  // Results differ per viewer (guests: public, customers: public + own private, staff: all).
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true, isMember: isStaff })

  return getRoadmap({ db: useDB(), orgId }, boardId, session?.user.id, locale, translate, isStaff)
})
