import type { Content } from '../agent/content'
import { normalizeLanguageCode, type LocaleCode } from '../constants/locales'

export interface InboxTranslatableItem {
  id: string
  authorType: string
  content: Content
  translation?: {
    locale: string
    sourceLocale: string | null
    translatedParts: Content['parts']
  } | null
}

export interface MessageTranslationDisplayOptions {
  workingLocale: LocaleCode
  isShowingOriginal: boolean
  autoTranslateIncoming: boolean
  isManuallyTranslated: boolean
}

export interface MessageLanguageState {
  kind: 'none' | 'showing_translation' | 'showing_original'
  sourceLocale: string | null
  targetLocale: LocaleCode
}

export function hasWorkingTranslation(item: InboxTranslatableItem, workingLocale: LocaleCode): boolean {
  if (item.authorType === 'internal_note' || item.authorType === 'system') return false
  if (!item.translation || item.translation.locale !== workingLocale) return false
  const src = normalizeLanguageCode(item.translation.sourceLocale)
  if (src && src === workingLocale) return false
  return item.translation.translatedParts.some((part, index) => {
    const original = item.content.parts[index]
    return part.type === 'text' && original?.type === 'text' && part.text.trim() !== original.text.trim()
  })
}

export function hasLanguageAction(
  item: InboxTranslatableItem,
  workingLocale: LocaleCode,
  plainText: string,
): boolean {
  if (item.authorType === 'internal_note' || item.authorType === 'system') return false
  if (hasWorkingTranslation(item, workingLocale)) return true
  if (!plainText.trim()) return false
  // Only a translation of this message can establish its language.
  return item.translation?.locale !== workingLocale
}

export function showsWorkingTranslation(
  item: InboxTranslatableItem,
  options: MessageTranslationDisplayOptions,
): boolean {
  if (!hasWorkingTranslation(item, options.workingLocale)) return false
  if (options.isShowingOriginal) return false
  return options.autoTranslateIncoming || options.isManuallyTranslated
}

export function resolveMessageLanguageState(
  item: InboxTranslatableItem,
  options: MessageTranslationDisplayOptions & { plainText: string },
): MessageLanguageState {
  const sourceLocale = normalizeLanguageCode(item.translation?.sourceLocale)
  if (!hasLanguageAction(item, options.workingLocale, options.plainText)) {
    return { kind: 'none', sourceLocale, targetLocale: options.workingLocale }
  }
  if (showsWorkingTranslation(item, options)) {
    return { kind: 'showing_translation', sourceLocale, targetLocale: options.workingLocale }
  }
  return { kind: 'showing_original', sourceLocale, targetLocale: options.workingLocale }
}

export function deriveConversationCustomerLocale(
  items: readonly Pick<InboxTranslatableItem, 'authorType' | 'translation'>[],
  fallbackCustomerLocale?: string | null,
): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!item || item.authorType !== 'customer') continue
    const src = normalizeLanguageCode(item.translation?.sourceLocale)
    if (src) return src
  }
  return normalizeLanguageCode(fallbackCustomerLocale) ?? null
}
