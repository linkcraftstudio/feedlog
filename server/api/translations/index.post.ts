import { z } from 'zod/v4'
import { isTranslationConfigured, translateText } from '#layers/feedlog/server/lib/translation'
import { loadOrgTranslationMeta } from '#layers/feedlog/server/utils/read-translation'
import { normalizeLanguageCode } from '#layers/feedlog/shared/constants/locales'

const translateRequestSchema = z.object({
  fields: z.record(z.string().trim().min(1).max(64), z.string().max(100000)).refine(
    f => Object.values(f).some(v => v.trim().length > 0),
    { message: 'At least one non-empty field is required' },
  ),
  targetLocale: z.string().trim().min(2).max(16),
  sourceLocale: z.string().trim().min(2).max(16).optional(),
  format: z.enum(['text', 'markdown']).optional().default('text'),
  maxLengths: z.record(z.string().trim().min(1).max(64), z.number().int().positive().max(100000)).optional(),
})

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgMember(event)
  const body = await readValidatedBody(event, translateRequestSchema.parse)

  const targetLocale = normalizeLanguageCode(body.targetLocale)
  if (!targetLocale) {
    throw createError({ statusCode: 400, message: 'Invalid targetLocale' })
  }
  const sourceLocale = normalizeLanguageCode(body.sourceLocale) ?? undefined

  if (sourceLocale !== targetLocale && !isTranslationConfigured()) {
    throw createError({
      statusCode: 503,
      message: 'Translation model is not configured',
      data: { code: 'translation_unconfigured' },
    })
  }

  const { glossary } = await loadOrgTranslationMeta(orgId)
  return await translateText({
    fields: body.fields,
    targetLocale,
    sourceLocale,
    format: body.format,
    maxLengths: body.maxLengths,
    glossary,
  })
})
