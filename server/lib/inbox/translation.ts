import type { Content } from '../../../shared/agent/content'
import {
  computeTranslationHash,
  translateWithCache,
  type CachedTranslationEntry,
  type TranslationCacheDb,
} from '../translation'

export function extractConversationItemFields(parts: Content['parts']): Record<string, string> {
  const fields: Record<string, string> = {}
  parts.forEach((part, idx) => {
    if (part.type === 'text' && part.text.trim()) {
      fields[`p${idx}`] = part.text
    }
  })
  return fields
}

export function applyConversationItemFields(
  parts: Content['parts'],
  translatedFields: Record<string, string>,
): Content['parts'] {
  return parts.map((part, idx) => {
    if (part.type !== 'text') return part
    const translated = translatedFields[`p${idx}`]
    return translated !== undefined ? { ...part, text: translated } : part
  })
}

export async function translateConversationItems(options: {
  db: TranslationCacheDb
  orgId: string
  rows: Array<{ id: string; content: Content }>
  targetLocale: string
  glossary?: readonly string[]
}): Promise<Map<string, CachedTranslationEntry>> {
  const cacheItems = []
  const passthrough = new Map<string, CachedTranslationEntry>()

  for (const row of options.rows) {
    const fields = extractConversationItemFields(row.content.parts)
    if (!Object.keys(fields).length) {
      passthrough.set(row.id, {
        status: 'ready',
        sourceLocale: null,
        payload: { parts: row.content.parts },
        updatedAt: new Date().toISOString(),
      })
      continue
    }
    cacheItems.push({
      id: row.id,
      sourceHash: computeTranslationHash(fields),
      fields,
      buildPayload: (translatedFields: Record<string, string>) => ({
        parts: applyConversationItemFields(row.content.parts, translatedFields),
      }),
    })
  }

  if (!cacheItems.length) return passthrough

  const translated = await translateWithCache({
    db: options.db,
    orgId: options.orgId,
    entityType: 'conversation_item',
    items: cacheItems,
    targetLocale: options.targetLocale,
    glossary: options.glossary,
    context: 'Customer support conversation message',
  })

  for (const [id, entry] of passthrough) {
    translated.set(id, entry)
  }
  return translated
}
