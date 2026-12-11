import { normalizeLanguageCode, type LocaleCode } from '../constants/locales'
import { stripNonProse } from './locale-guard'

export interface FeedbackTranslationEntryLike {
  status: 'pending' | 'ready' | 'failed'
  sourceLocale?: string | null
  payload?: {
    title?: string
    excerpt?: string | null
    content?: string
  }
}

export interface FeedbackOriginalFields {
  title?: string | null
  excerpt?: string | null
  content?: string | null
}

export interface FeedbackBadgeState {
  kind: 'showing_translation' | 'showing_original'
  sourceLocale: string | null
}

export function hasDistinctFeedbackTranslation(
  entry: FeedbackTranslationEntryLike | undefined,
  activeLocale: LocaleCode,
  original?: FeedbackOriginalFields | string,
): boolean {
  if (!entry || entry.status !== 'ready' || !entry.payload) return false
  const src = normalizeLanguageCode(entry.sourceLocale)
  if (src && src === activeLocale) return false

  if (typeof original === 'string') {
    const translated = (entry.payload.content ?? entry.payload.title ?? entry.payload.excerpt ?? '').trim()
    return Boolean(translated) && translated !== original.trim()
  }

  if (original) {
    const checks: Array<[string | null | undefined, string | null | undefined]> = [
      [entry.payload.title, original.title],
      [entry.payload.excerpt, original.excerpt],
      [entry.payload.content, original.content],
    ]
    return checks.some(([translated, raw]) => {
      const t = (translated ?? '').trim()
      if (!t) return false
      return t !== (raw ?? '').trim()
    })
  }

  return Boolean((entry.payload.content ?? entry.payload.title ?? entry.payload.excerpt ?? '').trim())
}

export function resolveFeedbackBadgeState(
  entry: FeedbackTranslationEntryLike | undefined,
  options: {
    activeLocale: LocaleCode
    isShowingOriginal: boolean
    original?: FeedbackOriginalFields | string
  },
): FeedbackBadgeState | null {
  if (!hasDistinctFeedbackTranslation(entry, options.activeLocale, options.original)) return null
  const sourceLocale = normalizeLanguageCode(entry?.sourceLocale)
  return {
    kind: options.isShowingOriginal ? 'showing_original' : 'showing_translation',
    sourceLocale,
  }
}

function combineOriginalText(original?: FeedbackOriginalFields | string): string {
  if (original === undefined) return ''
  if (typeof original === 'string') return original
  return [original.title, original.excerpt, original.content]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
}

function hasNonEmptyOriginalText(original?: FeedbackOriginalFields | string): boolean {
  if (original === undefined) return true
  return combineOriginalText(original).trim().length > 0
}

const LATIN_STOPWORDS: Record<'en' | 'es' | 'fr' | 'de' | 'pt' | 'it', ReadonlySet<string>> = {
  en: new Set([
    'the', 'and', 'for', 'with', 'this', 'that', 'please', 'add', 'when', 'from', 'have',
    'would', 'could', 'should', 'your', 'our', 'not', 'but', 'are', 'was', 'were', 'been',
    'can', 'will', 'does', 'how', 'why', 'into', 'also', 'only', 'instead', 'really', 'too',
    'especially', 'working', 'support', 'need', 'want', 'allow', 'all', 'current', 'page',
  ]),
  es: new Set([
    'el', 'la', 'los', 'las', 'para', 'por', 'con', 'una', 'que', 'pero', 'como', 'más',
    'está', 'este', 'esta', 'también', 'cuando', 'desde', 'favor', 'gracias', 'puede', 'puedo',
  ]),
  fr: new Set([
    'le', 'la', 'les', 'des', 'pour', 'avec', 'dans', 'une', 'que', 'mais', 'pas', 'est',
    'sont', 'nous', 'vous', 'cette', 'sur', 'plus', 'merci', 'quand', 'bonjour', 'ajouter',
  ]),
  de: new Set([
    'der', 'die', 'das', 'und', 'für', 'mit', 'ein', 'eine', 'nicht', 'ist', 'sind', 'wir',
    'sie', 'auf', 'bitte', 'auch', 'wenn', 'nach', 'über', 'danke', 'kann', 'können',
  ]),
  pt: new Set([
    'os', 'as', 'para', 'com', 'uma', 'que', 'mas', 'não', 'está', 'são', 'por', 'mais',
    'também', 'quando', 'pelo', 'pela', 'obrigado', 'favor', 'pode', 'adicionar', 'como',
  ]),
  it: new Set([
    'il', 'lo', 'gli', 'per', 'con', 'una', 'che', 'ma', 'non', 'sono', 'siamo', 'questo',
    'questa', 'anche', 'quando', 'grazie', 'favore', 'aggiungere', 'posso', 'come',
  ]),
}

const FOREIGN_DIACRITICS_FOR_EN = /[äöüßñ¿¡çãõàâéèêëîïôùûüœæ]/i
const VIETNAMESE_SPECIFIC = /[ăđơưĂĐƠƯằắẳẵặầấẩẫậềếểễệồốổỗộờớởỡợừứửữự]/

export function looksLikeLocale(text: string, targetLocale: LocaleCode): boolean {
  const cleaned = stripNonProse(text)
  if (!cleaned) return false

  const letters = cleaned.match(/\p{L}/gu) ?? []
  if (!letters.length) return false

  const hanCount = (cleaned.match(/\p{Script=Han}/gu) ?? []).length
  const kanaCount = (cleaned.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length
  const hangulCount = (cleaned.match(/\p{Script=Hangul}/gu) ?? []).length
  const cyrillicCount = (cleaned.match(/\p{Script=Cyrillic}/gu) ?? []).length
  const latinCount = (cleaned.match(/\p{Script=Latin}/gu) ?? []).length

  if (targetLocale === 'zh' || targetLocale === 'zh-TW') {
    if (kanaCount > 0 || hangulCount > 0 || cyrillicCount > 0) return false
    return hanCount >= 2 && (hanCount / letters.length >= 0.25 || hanCount >= 4)
  }
  if (targetLocale === 'ja') {
    return kanaCount > 0
  }
  if (targetLocale === 'ko') {
    return hangulCount > 0
  }
  if (targetLocale === 'ru') {
    return cyrillicCount > 0 && cyrillicCount / letters.length >= 0.3
  }
  if (targetLocale === 'vi') {
    return latinCount / letters.length >= 0.7 && VIETNAMESE_SPECIFIC.test(cleaned)
  }

  // Latin UI locales: en, es, fr, de, pt, it
  if (latinCount / letters.length < 0.75) return false
  if (VIETNAMESE_SPECIFIC.test(cleaned)) return false
  if (targetLocale === 'en' && FOREIGN_DIACRITICS_FOR_EN.test(cleaned)) return false

  const words = cleaned.toLowerCase().match(/[\p{Script=Latin}]+/gu) ?? []
  if (words.length < 2) return false

  const scores = new Map<string, number>()
  for (const [loc, set] of Object.entries(LATIN_STOPWORDS)) {
    let score = 0
    for (const w of words) {
      if (set.has(w)) score++
    }
    scores.set(loc, score)
  }

  const targetScore = scores.get(targetLocale) ?? 0
  if (targetScore < 1) return false
  for (const [loc, score] of scores) {
    if (loc !== targetLocale && score >= targetScore) return false
  }
  return true
}

export function shouldDisplayFeedbackTranslation(
  entry: FeedbackTranslationEntryLike | undefined,
  options: {
    activeLocale: LocaleCode
    isDashboard: boolean
    isRequested: boolean
    isShowingOriginal: boolean
    original?: FeedbackOriginalFields | string
  },
): boolean {
  if (!hasDistinctFeedbackTranslation(entry, options.activeLocale, options.original)) return false
  if (options.isShowingOriginal) return false
  return options.isDashboard ? true : options.isRequested
}

export function canOfferFeedbackTranslation(
  entry: FeedbackTranslationEntryLike | undefined,
  options: {
    activeLocale: LocaleCode
    localeEnabled: boolean
    original?: FeedbackOriginalFields | string
  },
): boolean {
  if (!options.localeEnabled) return false
  if (!hasNonEmptyOriginalText(options.original)) return false
  if (entry?.status === 'ready') {
    return hasDistinctFeedbackTranslation(entry, options.activeLocale, options.original)
  }
  const combined = combineOriginalText(options.original)
  if (combined && looksLikeLocale(combined, options.activeLocale)) return false
  return true
}
