import { normalizeLocale, type LocaleCode } from '../constants/locales'

export const EDITOR_DETECT_MIN_CHARS = 40

/**
 * Strips code blocks, inline code, URLs, HTML tags, and protected glossary terms
 * so technical tokens never skew prose length or language detection.
 */
export function stripNonProse(text: string, glossary: readonly string[] = []): string {
  let stripped = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]+>/g, ' ')

  for (const term of glossary) {
    const clean = term.trim()
    if (clean) stripped = stripped.split(clean).join(' ')
  }
  return stripped.replace(/\s+/g, ' ').trim()
}

export function hasEnoughProseForDetection(
  text: string,
  glossary: readonly string[] = [],
  minChars = EDITOR_DETECT_MIN_CHARS,
): boolean {
  const cleaned = stripNonProse(text, glossary)
  const compact = cleaned.replace(/[\s\d\p{P}\p{S}]/gu, '')
  return compact.length >= minChars
}

/**
 * Normalizes a detected language tag against the active editor slot locale.
 * Simplified and Traditional Chinese share script overlap and should not cross-warn.
 */
export function resolveLocaleMismatch(
  slotLocale: LocaleCode,
  detectedRaw: string | null | undefined,
): LocaleCode | null {
  const detectedUi = normalizeLocale(detectedRaw)
  if (!detectedUi || detectedUi === slotLocale) return null
  if ((slotLocale === 'zh' || slotLocale === 'zh-TW') && detectedUi === 'zh') return null
  return detectedUi
}
