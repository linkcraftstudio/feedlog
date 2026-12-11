import { getFeedbackDetail } from '#layers/feedlog/server/services/feedback-web-queries'
import { resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'

export default defineEventHandler(async (event): Promise<PostDetail> => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const slug = getRouterParam(event, 'postId')!
  const query = getQuery(event)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const role = await getOrgMemberRole(session, orgId)
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true, isMember: Boolean(role) })

  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return getFeedbackDetail({ db: useDB(), orgId }, slug, session?.user.id, role, locale, translate)
})
