import sampleTranslations from '../onboarding/sample-translations.json'
import { normalizeLocale, type LocaleCode } from '../../../shared/constants/locales'
import { generateExcerpt } from '../../../shared/utils/markdown'
import type { ContentTranslationEntityType, ContentTranslationPayload } from '../../db/schemas/translation'

type SampleFeedbackLocaleEntry = { title: string; content: string }
type SampleFeedbackLocaleMap = Record<LocaleCode, SampleFeedbackLocaleEntry>
type SampleMessageLocaleMap = Record<LocaleCode, string>

const feedbackByKey = new Map<string, SampleFeedbackLocaleMap>()
for (const locales of Object.values(sampleTranslations.feedback) as SampleFeedbackLocaleMap[]) {
  const key = JSON.stringify({ title: locales.en.title, content: locales.en.content })
  feedbackByKey.set(key, locales)
}

const messageByText = new Map<string, SampleMessageLocaleMap>()
for (const locales of Object.values(sampleTranslations.messages) as SampleMessageLocaleMap[]) {
  messageByText.set(locales.en, locales)
}

const ALLOWED_POST_FIELD_KEYS = new Set(['title', 'content', 'excerpt'])

export interface StaticSampleTranslationResult {
  sourceLocale: LocaleCode
  fields: Record<string, string>
}

export function resolveStaticSampleTranslation(
  entityType: ContentTranslationEntityType,
  fields: Record<string, string>,
  targetLocale: string,
): StaticSampleTranslationResult | null {
  const locale = normalizeLocale(targetLocale)
  if (!locale) return null

  if (entityType === 'post') {
    if (typeof fields.title !== 'string' || typeof fields.content !== 'string') return null
    for (const key of Object.keys(fields)) {
      if (!ALLOWED_POST_FIELD_KEYS.has(key)) return null
    }
    const hit = feedbackByKey.get(JSON.stringify({ title: fields.title, content: fields.content }))
    if (!hit) return null
    const localized = hit[locale]
    return {
      sourceLocale: 'en',
      fields: {
        title: localized.title,
        content: localized.content,
        ...('excerpt' in fields ? { excerpt: generateExcerpt(localized.content) } : {}),
      },
    }
  }

  if (entityType === 'conversation_item') {
    const entries = Object.entries(fields)
    let matchedAny = false
    const mapped: Record<string, string> = {}
    for (const [key, value] of entries) {
      if (!value.trim()) {
        mapped[key] = value
        continue
      }
      const hit = messageByText.get(value)
      if (!hit) return null
      mapped[key] = hit[locale]
      matchedAny = true
    }
    if (!matchedAny) return null
    return {
      sourceLocale: 'en',
      fields: mapped,
    }
  }

  return null
}

export function fillStaticSamplePostTranslations<
  T extends {
    status: 'pending' | 'ready' | 'failed'
    sourceLocale: string | null
    payload: ContentTranslationPayload
    updatedAt?: string
  },
>(
  cached: Map<string, T>,
  rows: ReadonlyArray<{ id: string; title: string; content: string; excerpt?: string | null }>,
  targetLocale: string,
): Map<string, T> {
  const nowIso = new Date().toISOString()
  for (const r of rows) {
    if (cached.has(r.id)) continue
    const fields: Record<string, string> = { title: r.title, content: r.content }
    if (r.excerpt) fields.excerpt = r.excerpt
    const hit = resolveStaticSampleTranslation('post', fields, targetLocale)
    if (!hit) continue
    cached.set(r.id, {
      status: 'ready',
      sourceLocale: hit.sourceLocale,
      payload: {
        title: hit.fields.title,
        content: hit.fields.content,
        excerpt: hit.fields.excerpt ?? (hit.fields.content ? generateExcerpt(hit.fields.content) : null),
      },
      updatedAt: nowIso,
    } as T)
  }
  return cached
}
