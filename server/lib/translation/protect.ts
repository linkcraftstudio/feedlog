import { localizedSamplePrefix } from '../../../shared/utils/sample-prefix'

const TOKEN_PREFIX = '[[FL_KEEP_'
const TOKEN_SUFFIX = ']]'

export interface ProtectMarkdownOptions {
  samplePrefixLocale?: string | null
}

export interface ProtectedText {
  masked: string
  tokens: string[]
}

export interface RestoredText {
  text: string
  intact: boolean
}

/**
 * Masks fenced code blocks, inline code spans, Markdown link/image URLs,
 * bare HTTP(S) URLs, and leading `[Sample]` prefixes so LLM translation
 * preserves syntax, URLs, and sample markers reliably.
 */
export function protectMarkdown(input: string, options?: ProtectMarkdownOptions): ProtectedText {
  const tokens: string[] = []
  const stash = (value: string) => {
    const idx = tokens.length
    tokens.push(value)
    return `${TOKEN_PREFIX}${idx}${TOKEN_SUFFIX}`
  }

  let masked = input
  // 1. Fenced code blocks (``` or ~~~)
  masked = masked.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, match => stash(match))
  // 2. Inline code spans
  masked = masked.replace(/`[^`\r\n]+`/g, match => stash(match))
  // 3. Markdown link / image destinations: keep `[label]` translatable, lock `(url)`
  masked = masked.replace(/\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g, (_, inner: string) => `](${stash(inner)})`)
  // 4. Remaining bare URLs (ASCII URL chars only; keep trailing sentence punctuation outside token)
  masked = masked.replace(/https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+/g, (match) => {
    const trimmed = match.replace(/[.,;:!?]+$/, '')
    const suffix = match.slice(trimmed.length)
    return `${stash(trimmed)}${suffix}`
  })
  // 5. Leading [Sample] marker: prevent LLM from dropping/altering it,
  //    and localize to targetLocale when requested.
  masked = masked.replace(/^\[Sample\](?=\s|$)/, (match) => {
    const replacement = options?.samplePrefixLocale
      ? localizedSamplePrefix(options.samplePrefixLocale).trimEnd()
      : match
    return stash(replacement)
  })

  return { masked, tokens }
}

export function restoreMarkdown(masked: string, tokens: readonly string[]): RestoredText {
  if (!tokens.length) return { text: masked, intact: true }

  const seen = new Set<number>()
  const text = masked.replace(/\[\[FL_KEEP_(\d+)\]\]/g, (full, rawIndex: string) => {
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 0 || index >= tokens.length) return full
    seen.add(index)
    return tokens[index]!
  })

  return {
    text,
    intact: seen.size === tokens.length,
  }
}
