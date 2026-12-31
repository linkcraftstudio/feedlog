import { normalizeLocale, type LocaleCode } from '../constants/locales'

export const SAMPLE_PREFIX = '[Sample] '

export const SAMPLE_PREFIX_BY_LOCALE: Record<LocaleCode, string> = {
  en: '[Sample] ',
  zh: '[示例] ',
  'zh-TW': '[範例] ',
  ja: '[サンプル] ',
  ko: '[샘플] ',
  es: '[Ejemplo] ',
  fr: '[Exemple] ',
  de: '[Beispiel] ',
  pt: '[Exemplo] ',
  ru: '[Пример] ',
  it: '[Esempio] ',
  vi: '[Mẫu] ',
}

const KNOWN_SAMPLE_PREFIX_REGEX = new RegExp(
  `^(?:${Object.values(SAMPLE_PREFIX_BY_LOCALE)
    .map(prefix => prefix.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})\\s*`,
)

export function hasSamplePrefix(text: string | null | undefined): boolean {
  return Boolean(text && /^\[Sample\]\s+/.test(text))
}

export function hasKnownSamplePrefix(text: string | null | undefined): boolean {
  return Boolean(text && KNOWN_SAMPLE_PREFIX_REGEX.test(text.trimStart()))
}

export function localizedSamplePrefix(targetLocale: string | null | undefined): string {
  const norm = normalizeLocale(targetLocale)
  return norm ? SAMPLE_PREFIX_BY_LOCALE[norm] : SAMPLE_PREFIX
}

export function stripKnownSamplePrefix(text: string): string {
  return text.replace(KNOWN_SAMPLE_PREFIX_REGEX, '')
}

export function applyLocalizedSamplePrefix(
  originalText: string | null | undefined,
  translatedText: string,
  targetLocale: string | null | undefined,
  maxLength?: number,
): string {
  const output = hasSamplePrefix(originalText)
    ? (() => {
        const body = stripKnownSamplePrefix(translatedText).trimStart()
        return body ? `${localizedSamplePrefix(targetLocale)}${body}` : translatedText
      })()
    : translatedText
  if (!maxLength || output.length <= maxLength) return output
  return `${output.slice(0, maxLength).replace(/…+$/, '')}…`
}
