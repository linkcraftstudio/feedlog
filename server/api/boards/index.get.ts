import { boardOverview } from '../../services/boards'
import { resolveReadTranslationContext } from '../../utils/read-translation'
import { parseStatusParam } from '#layers/feedlog/shared/types/post'

export default defineEventHandler(async (event) => {
  const orgId = event.context.orgId!
  const query = getQuery(event)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: true })
  return boardOverview(
    { db: useDB(), orgId },
    parseStatusParam(query.status),
    { locale, translate },
  )
})
