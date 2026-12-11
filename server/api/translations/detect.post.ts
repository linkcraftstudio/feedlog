import { z } from 'zod/v4'
import { detectTextLanguage, isTranslationConfigured } from '#layers/feedlog/server/lib/translation'
import { loadOrgTranslationMeta } from '#layers/feedlog/server/utils/read-translation'

const detectRequestSchema = z.object({
  text: z.string().trim().min(1).max(2000),
})

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgMember(event)
  const body = await readValidatedBody(event, detectRequestSchema.parse)

  if (!isTranslationConfigured()) {
    return { locale: null }
  }

  const { glossary } = await loadOrgTranslationMeta(orgId)
  return {
    locale: await detectTextLanguage({ text: body.text, glossary }),
  }
})
