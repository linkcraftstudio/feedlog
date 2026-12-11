import { getRoadmap } from '#layers/feedlog/server/services/feedback-web-queries'
import { resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'

export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const query = getQuery(event)
  const boardId = query.boardId as string | undefined
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true })

  return getRoadmap({ db: useDB(), orgId }, boardId, session?.user.id, locale, translate)
})
