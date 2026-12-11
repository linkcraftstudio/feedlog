export const SUPPORTED_LOCALE_CODES = [
  'en',
  'zh',
  'zh-TW',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt',
  'ru',
  'it',
  'vi',
] as const

export type LocaleCode = (typeof SUPPORTED_LOCALE_CODES)[number]

export const DEFAULT_LOCALE: LocaleCode = 'en'

export interface LocaleMeta {
  code: LocaleCode
  language: string
  name: string
  englishName: string
  shortBadge: string
  dir: 'ltr'
}

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  { code: 'en', language: 'en-US', name: 'English', englishName: 'English', shortBadge: 'EN', dir: 'ltr' },
  { code: 'zh', language: 'zh-CN', name: '简体中文', englishName: 'Simplified Chinese', shortBadge: 'ZH', dir: 'ltr' },
  { code: 'zh-TW', language: 'zh-TW', name: '繁體中文', englishName: 'Traditional Chinese', shortBadge: 'ZH-TW', dir: 'ltr' },
  { code: 'ja', language: 'ja-JP', name: '日本語', englishName: 'Japanese', shortBadge: 'JA', dir: 'ltr' },
  { code: 'ko', language: 'ko-KR', name: '한국어', englishName: 'Korean', shortBadge: 'KO', dir: 'ltr' },
  { code: 'es', language: 'es-ES', name: 'Español', englishName: 'Spanish', shortBadge: 'ES', dir: 'ltr' },
  { code: 'fr', language: 'fr-FR', name: 'Français', englishName: 'French', shortBadge: 'FR', dir: 'ltr' },
  { code: 'de', language: 'de-DE', name: 'Deutsch', englishName: 'German', shortBadge: 'DE', dir: 'ltr' },
  { code: 'pt', language: 'pt-BR', name: 'Português', englishName: 'Portuguese', shortBadge: 'PT', dir: 'ltr' },
  { code: 'ru', language: 'ru-RU', name: 'Русский', englishName: 'Russian', shortBadge: 'RU', dir: 'ltr' },
  { code: 'it', language: 'it-IT', name: 'Italiano', englishName: 'Italian', shortBadge: 'IT', dir: 'ltr' },
  { code: 'vi', language: 'vi-VN', name: 'Tiếng Việt', englishName: 'Vietnamese', shortBadge: 'VI', dir: 'ltr' },
]

const LOCALE_MAP = new Map<LocaleCode, LocaleMeta>(SUPPORTED_LOCALES.map(item => [item.code, item]))
const LOCALE_SET = new Set<string>(SUPPORTED_LOCALE_CODES)

export function isSupportedLocale(value: unknown): value is LocaleCode {
  return typeof value === 'string' && LOCALE_SET.has(value)
}

export function normalizeLocale(input: string | null | undefined): LocaleCode | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase().replace(/_/g, '-')

  // Explicit Traditional Chinese mapping before generic `zh` base subtag.
  if (
    lower === 'zh-tw'
    || lower === 'zh-hk'
    || lower === 'zh-mo'
    || lower.startsWith('zh-hant')
  ) {
    return 'zh-TW'
  }
  if (
    lower === 'zh'
    || lower === 'zh-cn'
    || lower === 'zh-sg'
    || lower.startsWith('zh-hans')
  ) {
    return 'zh'
  }

  const base = lower.split('-')[0] ?? ''
  return isSupportedLocale(base) ? base : null
}

const LEGACY_ISO_ALIASES: Record<string, string> = {
  iw: 'he',
  in: 'id',
  ji: 'yi',
  fil: 'tl',
}

/**
 * Normalizes any valid BCP-47 language tag (not limited to the 12 UI locales)
 * for customer-supplied Widget/Inbox messages and arbitrary target translations.
 */
export function normalizeLanguageCode(input: string | null | undefined): string | null {
  const uiLocale = normalizeLocale(input)
  if (uiLocale) return uiLocale
  if (!input) return null
  const trimmed = input.trim().toLowerCase().replace(/_/g, '-')
  if (!trimmed || trimmed.length > 16 || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(trimmed)) {
    return null
  }
  const primary = trimmed.split('-')[0] ?? ''
  const canonical = LEGACY_ISO_ALIASES[primary] ?? primary
  if (!/^[a-z]{2,3}$/.test(canonical)) return null
  return canonical
}

export interface InboxLanguageOption {
  code: string
  name: string
  englishName: string
}

export const INBOX_COMMON_LANGUAGES: readonly InboxLanguageOption[] = [
  ...SUPPORTED_LOCALES.map(l => ({ code: l.code, name: l.name, englishName: l.englishName })),
  // Middle East, Europe & Africa
  { code: 'ar', name: 'العربية', englishName: 'Arabic' },
  { code: 'nl', name: 'Nederlands', englishName: 'Dutch' },
  { code: 'pl', name: 'Polski', englishName: 'Polish' },
  { code: 'tr', name: 'Türkçe', englishName: 'Turkish' },
  { code: 'uk', name: 'Українська', englishName: 'Ukrainian' },
  { code: 'sv', name: 'Svenska', englishName: 'Swedish' },
  { code: 'he', name: 'עברית', englishName: 'Hebrew' },
  { code: 'el', name: 'Ελληνικά', englishName: 'Greek' },
  { code: 'cs', name: 'Čeština', englishName: 'Czech' },
  { code: 'ro', name: 'Română', englishName: 'Romanian' },
  { code: 'da', name: 'Dansk', englishName: 'Danish' },
  { code: 'fi', name: 'Suomi', englishName: 'Finnish' },
  { code: 'nb', name: 'Norsk bokmål', englishName: 'Norwegian' },
  { code: 'hu', name: 'Magyar', englishName: 'Hungarian' },
  { code: 'bg', name: 'Български', englishName: 'Bulgarian' },
  { code: 'sk', name: 'Slovenčina', englishName: 'Slovak' },
  { code: 'hr', name: 'Hrvatski', englishName: 'Croatian' },
  { code: 'sr', name: 'Српски', englishName: 'Serbian' },
  { code: 'sl', name: 'Slovenščina', englishName: 'Slovenian' },
  { code: 'lt', name: 'Lietuvių', englishName: 'Lithuanian' },
  { code: 'lv', name: 'Latviešu', englishName: 'Latvian' },
  { code: 'et', name: 'Eesti', englishName: 'Estonian' },
  { code: 'ca', name: 'Català', englishName: 'Catalan' },
  { code: 'eu', name: 'Euskara', englishName: 'Basque' },
  { code: 'gl', name: 'Galego', englishName: 'Galician' },
  { code: 'is', name: 'Íslenska', englishName: 'Icelandic' },
  { code: 'ga', name: 'Gaeilge', englishName: 'Irish' },
  { code: 'cy', name: 'Cymraeg', englishName: 'Welsh' },
  { code: 'sq', name: 'Shqip', englishName: 'Albanian' },
  { code: 'mk', name: 'Македонски', englishName: 'Macedonian' },
  { code: 'bs', name: 'Bosanski', englishName: 'Bosnian' },
  { code: 'be', name: 'Беларуская', englishName: 'Belarusian' },
  { code: 'mt', name: 'Malti', englishName: 'Maltese' },
  { code: 'fa', name: 'فارسی', englishName: 'Persian' },
  { code: 'sw', name: 'Kiswahili', englishName: 'Swahili' },
  { code: 'am', name: 'አማርኛ', englishName: 'Amharic' },
  { code: 'af', name: 'Afrikaans', englishName: 'Afrikaans' },
  // South, Southeast & Central Asia
  { code: 'th', name: 'ไทย', englishName: 'Thai' },
  { code: 'id', name: 'Bahasa Indonesia', englishName: 'Indonesian' },
  { code: 'ms', name: 'Bahasa Melayu', englishName: 'Malay' },
  { code: 'tl', name: 'Tagalog', englishName: 'Tagalog' },
  { code: 'hi', name: 'हिन्दी', englishName: 'Hindi' },
  { code: 'bn', name: 'বাংলা', englishName: 'Bengali' },
  { code: 'ur', name: 'اردو', englishName: 'Urdu' },
  { code: 'ta', name: 'தமிழ்', englishName: 'Tamil' },
  { code: 'te', name: 'తెలుగు', englishName: 'Telugu' },
  { code: 'mr', name: 'मराठी', englishName: 'Marathi' },
  { code: 'gu', name: 'ગુજરાતી', englishName: 'Gujarati' },
  { code: 'kn', name: 'ಕನ್ನಡ', englishName: 'Kannada' },
  { code: 'ml', name: 'മലയാളം', englishName: 'Malayalam' },
  { code: 'pa', name: 'ਪੰਜਾਬੀ', englishName: 'Punjabi' },
  { code: 'si', name: 'සිංහල', englishName: 'Sinhala' },
  { code: 'ne', name: 'नेपाली', englishName: 'Nepali' },
  { code: 'my', name: 'မြန်မာဘာသာ', englishName: 'Burmese' },
  { code: 'km', name: 'ខ្មែរ', englishName: 'Khmer' },
  { code: 'lo', name: 'ລາວ', englishName: 'Lao' },
  { code: 'mn', name: 'Монгол', englishName: 'Mongolian' },
  { code: 'kk', name: 'Қазақ тілі', englishName: 'Kazakh' },
  { code: 'uz', name: 'Oʻzbekcha', englishName: 'Uzbek' },
  { code: 'az', name: 'Azərbaycanca', englishName: 'Azerbaijani' },
  { code: 'ka', name: 'ქართული', englishName: 'Georgian' },
  { code: 'hy', name: 'Հայերեն', englishName: 'Armenian' },
]

export function formatLanguageShortBadge(code: string | null | undefined): string {
  const norm = normalizeLanguageCode(code)
  if (!norm) return ''
  if (norm === 'zh-TW') return 'TW'
  return (norm.split('-')[0] ?? norm).toUpperCase()
}

export function getLocaleMeta(code: LocaleCode): LocaleMeta {
  return LOCALE_MAP.get(code) ?? SUPPORTED_LOCALES[0]!
}

const DISPLAY_NAMES_CACHE = new Map<string, Intl.DisplayNames>()

function toIntlLocaleTag(code: string): string {
  if (code === 'zh') return 'zh-Hans'
  if (code === 'zh-TW') return 'zh-Hant'
  return code
}

export function formatLocaleDisplayName(
  code: string | null | undefined,
  displayLocale: string | null | undefined,
): string {
  const normTarget = normalizeLanguageCode(code)
  if (!normTarget) return code ?? ''

  const normDisplay = normalizeLocale(displayLocale) ?? DEFAULT_LOCALE
  const displayTag = toIntlLocaleTag(normDisplay)
  const targetTag = toIntlLocaleTag(normTarget)

  try {
    let formatter = DISPLAY_NAMES_CACHE.get(displayTag)
    if (!formatter) {
      formatter = new Intl.DisplayNames([displayTag], { type: 'language' })
      DISPLAY_NAMES_CACHE.set(displayTag, formatter)
    }
    const formatted = formatter.of(targetTag)
    if (formatted && formatted.toLowerCase() !== normTarget.toLowerCase()) return formatted
  } catch {
    // Fall back to static English metadata below when Intl.DisplayNames is unavailable.
  }
  if (isSupportedLocale(normTarget)) return getLocaleMeta(normTarget).englishName
  return INBOX_COMMON_LANGUAGES.find(l => l.code === normTarget)?.englishName ?? normTarget
}
