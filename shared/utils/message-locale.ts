import { normalizeLocale, type LocaleCode } from '../constants/locales'
import { stripNonProse } from './locale-guard'

const HAS_KANA = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF]/
const HAS_HANGUL = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/
const HAS_CYRILLIC = /[\u0400-\u04FF]/
const HAS_HAN = /\p{Script=Han}/u

const TRADITIONAL_HAN_RE = /[體國學萬與為這來會時點過進還對問關開頭書長門風飛馬魚鳥圖積價號設請謝顯帳單費編輯畫像轉換頁]/g
const SIMPLIFIED_HAN_RE = /[体国学万与为这来会时点过进还对问关开头书长门风飞马鱼鸟图积价号设请谢显账单费编辑画像转换页]/g

const VIETNAMESE_UNIQUE_RE = /[ăđơưĂĐƠƯảãạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộờớởỡợủũụừứửữựỳýỷỹỵ]/
const GERMAN_CHARS_RE = /[ßäöüÄÖÜ]/
const GERMAN_STOPWORDS_RE = /\b(?:wie|ich|nicht|ist|und|oder|kann|mein|meine|eine|ein|für|mit|bitte|danke|fehler|konto)\b/gi
const SPANISH_CHARS_RE = /[ñÑ¿¡]/
const SPANISH_STOPWORDS_RE = /\b(?:hola|gracias|cómo|como|puedo|para|por|qué|que|tengo|una|los|las|cuenta|precio|créditos)\b/gi
const PORTUGUESE_CHARS_RE = /[ãõÃÕ]/
const PORTUGUESE_STOPWORDS_RE = /\b(?:olá|obrigado|obrigada|como|posso|para|não|nao|você|voce|meu|minha|uma|conta|créditos)\b/gi
const FRENCH_CHARS_RE = /[çœæàâéèêëîïôùûüÿÇŒÆÀÂÉÈÊËÎÏÔÙÛÜŸ]/
const FRENCH_STOPWORDS_RE = /\b(?:bonjour|merci|comment|pourquoi|avec|dans|pour|est-ce|je|vous|mon|une|compte|crédits|combien)\b/gi
const ITALIAN_STOPWORDS_RE = /\b(?:ciao|grazie|come|posso|perché|perche|sono|questo|questa|degli|delle|quanto|costa|account)\b/gi

const LATIN_LOCALES = new Set<LocaleCode>(['en', 'es', 'fr', 'de', 'pt', 'it', 'vi'])

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/**
 * Infers the customer's message locale deterministically (<0.1ms, zero LLM cost)
 * from script and lightweight lexical signals so Agent help retrieval and citations
 * match the language the customer actually wrote in rather than the host Widget UI locale.
 */
export function inferCustomerMessageLocale(
  text: string | null | undefined,
  options?: {
    supportedLocales?: readonly LocaleCode[]
    uiLocale?: string | null
  },
): LocaleCode | null {
  if (!text) return null
  const cleaned = stripNonProse(text)
  const prose = cleaned.replace(/[\d\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!prose) return null

  const supported = options?.supportedLocales?.length ? new Set(options.supportedLocales) : null
  const uiNorm = normalizeLocale(options?.uiLocale)
  const isAllowed = (code: LocaleCode) => !supported || supported.has(code)

  // 1. Unambiguous non-Latin scripts (Kana MUST be checked before Han)
  if (HAS_KANA.test(prose)) return 'ja'
  if (HAS_HANGUL.test(prose)) return 'ko'
  if (HAS_CYRILLIC.test(prose)) return 'ru'

  if (HAS_HAN.test(prose)) {
    const supportsZh = isAllowed('zh')
    const supportsZhTw = isAllowed('zh-TW')
    if (supportsZh && !supportsZhTw) return 'zh'
    if (supportsZhTw && !supportsZh) return 'zh-TW'

    const tradCount = countMatches(prose, TRADITIONAL_HAN_RE)
    const simpCount = countMatches(prose, SIMPLIFIED_HAN_RE)
    if (tradCount > simpCount) return 'zh-TW'
    if (simpCount > tradCount) return 'zh'
    if (uiNorm === 'zh-TW') return 'zh-TW'
    return 'zh'
  }

  // 2. Latin-script languages
  const latinLetters = prose.match(/\p{Script=Latin}/gu)?.length ?? 0
  if (latinLetters < 3) return null

  if (VIETNAMESE_UNIQUE_RE.test(prose)) return 'vi'

  // Score accented / stopword signals for European Latin languages
  const scores: Array<{ code: LocaleCode; score: number }> = [
    { code: 'de', score: (GERMAN_CHARS_RE.test(prose) ? 2 : 0) + countMatches(prose, GERMAN_STOPWORDS_RE) },
    { code: 'es', score: (SPANISH_CHARS_RE.test(prose) ? 2 : 0) + countMatches(prose, SPANISH_STOPWORDS_RE) },
    { code: 'pt', score: (PORTUGUESE_CHARS_RE.test(prose) ? 2 : 0) + countMatches(prose, PORTUGUESE_STOPWORDS_RE) },
    { code: 'fr', score: (FRENCH_CHARS_RE.test(prose) ? 1 : 0) + countMatches(prose, FRENCH_STOPWORDS_RE) },
    { code: 'it', score: countMatches(prose, ITALIAN_STOPWORDS_RE) },
  ]
  const bestEuro = scores
    .filter(item => item.score >= 2 && isAllowed(item.code))
    .sort((a, b) => b.score - a.score)[0]
  if (bestEuro) return bestEuro.code

  // Short or English-like Latin text: preserve Latin UI locale if enabled, else prefer 'en'
  if (uiNorm && LATIN_LOCALES.has(uiNorm) && isAllowed(uiNorm)) {
    return uiNorm
  }
  if (isAllowed('en')) return 'en'
  if (options?.supportedLocales) {
    const firstLatin = options.supportedLocales.find(code => LATIN_LOCALES.has(code))
    if (firstLatin) return firstLatin
  }
  return 'en'
}

export function resolveAgentPreferredLocale(options: {
  messageTexts?: readonly string[]
  uiLocale?: string | null
  defaultLocale: LocaleCode
  supportedLocales: readonly LocaleCode[]
}): LocaleCode {
  const supportedSet = new Set<LocaleCode>(options.supportedLocales)

  for (const text of options.messageTexts ?? []) {
    const inferred = inferCustomerMessageLocale(text, {
      supportedLocales: options.supportedLocales,
      uiLocale: options.uiLocale,
    })
    if (inferred && supportedSet.has(inferred)) {
      return inferred
    }
  }

  const uiNorm = normalizeLocale(options.uiLocale)
  if (uiNorm && supportedSet.has(uiNorm)) {
    return uiNorm
  }

  return options.defaultLocale
}
