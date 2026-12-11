import { z } from 'zod'
import { SUPPORTED_LOCALE_CODES } from '../../../shared/constants/locales'

const bodySchema = z.strictObject({ locale: z.enum(SUPPORTED_LOCALE_CODES) })

// Records the interface language a signed-in user last chose. Transactional
// emails (auth, feedback notifications) are written in this language. It is
// deliberately separate from the per-workspace Inbox working language.
export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  if (!session?.user) throw createError({ statusCode: 401, message: 'Unauthorized' })
  const parsed = bodySchema.safeParse(await readBody(event).catch(() => null))
  if (!parsed.success) throw createError({ statusCode: 400, message: 'Invalid locale' })
  await syncUserLocale(session.user.id, parsed.data.locale)
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return { locale: parsed.data.locale }
})
