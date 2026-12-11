import type { LocaleCode } from '#layers/feedlog/shared/constants/locales'
import {
  EDITOR_DETECT_MIN_CHARS,
  hasEnoughProseForDetection,
  resolveLocaleMismatch,
  stripNonProse,
} from '#layers/feedlog/shared/utils/locale-guard'

interface BrowserLanguageDetector {
  detect: (input: string) => Promise<Array<{ detectedLanguage?: string; confidence?: number }>>
}

interface BrowserLanguageDetectorStatic {
  availability?: () => Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>
  create?: () => Promise<BrowserLanguageDetector>
}

const detectCache = new Map<string, string | null>()

async function detectViaBrowserApi(sample: string): Promise<string | null> {
  const api = (globalThis as { LanguageDetector?: BrowserLanguageDetectorStatic }).LanguageDetector
  if (!api?.create || typeof api.availability !== 'function') return null
  try {
    const status = await api.availability()
    if (status !== 'available') return null
    const detector = await api.create()
    const candidates = await detector.detect(sample)
    const top = candidates?.[0]
    if (!top?.detectedLanguage || (top.confidence ?? 0) < 0.6) return null
    return top.detectedLanguage
  } catch {
    return null
  }
}

/**
 * Detects obvious slot language mistakes in official editors after at least
 * `EDITOR_DETECT_MIN_CHARS` meaningful prose characters: prefers Chrome's built-in
 * `LanguageDetector` API when available, otherwise falls back to `POST /api/translations/detect`.
 */
export async function detectEditorLocaleMismatch(
  slotLocale: LocaleCode,
  title: string,
  content: string,
  glossary: readonly string[] = [],
): Promise<LocaleCode | null> {
  const combined = `${title}\n${content}`
  if (!hasEnoughProseForDetection(combined, glossary, EDITOR_DETECT_MIN_CHARS)) {
    return null
  }

  const sample = stripNonProse(combined, glossary).slice(0, 500)
  if (!sample) return null

  const cacheKey = `${slotLocale}:${sample.slice(0, 200)}`
  if (detectCache.has(cacheKey)) {
    return resolveLocaleMismatch(slotLocale, detectCache.get(cacheKey))
  }

  let detected = await detectViaBrowserApi(sample)
  if (!detected) {
    try {
      const res = await useApiFetch<{ locale: string | null }>('/api/translations/detect', {
        method: 'POST',
        body: { text: sample },
      })
      detected = res.locale
    } catch {
      detected = null
    }
  }

  if (detectCache.size >= 50) {
    const firstKey = detectCache.keys().next().value
    if (firstKey !== undefined) detectCache.delete(firstKey)
  }
  detectCache.set(cacheKey, detected)

  return resolveLocaleMismatch(slotLocale, detected)
}
