export const LONG_MARKDOWN_CHUNK_CHARS = 2500

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/
const HEADING_RE = /^#{1,6}\s/

/**
 * Splits long Markdown into bounded chunks without breaking fenced code blocks,
 * preserving exact round-trip fidelity via `chunks.join('\n') === markdown`.
 */
export function splitMarkdownChunks(
  markdown: string,
  maxChars = LONG_MARKDOWN_CHUNK_CHARS,
): string[] {
  if (maxChars <= 0 || markdown.length <= maxChars) {
    return [markdown]
  }

  const lines = markdown.split('\n')
  const chunks: string[] = []
  let current: string[] = []
  let currentLen = 0
  let fence: { char: string; len: number } | null = null

  const flush = () => {
    if (!current.length) return
    chunks.push(current.join('\n'))
    current = []
    currentLen = 0
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const prevLine = i > 0 ? lines[i - 1]! : ''

    if (fence) {
      current.push(line)
      currentLen += (current.length > 1 ? 1 : 0) + line.length
      const trimmed = line.trim()
      if (
        trimmed.length >= fence.len
        && trimmed[0] === fence.char
        && /^[`~]+$/.test(trimmed)
      ) {
        fence = null
      }
      continue
    }

    const fenceMatch = line.match(FENCE_OPEN_RE)
    if (fenceMatch) {
      if (current.length && currentLen >= Math.floor(maxChars * 0.65)) {
        flush()
      }
      const marker = fenceMatch[1]!
      fence = { char: marker[0]!, len: marker.length }
      current.push(line)
      currentLen += (current.length > 1 ? 1 : 0) + line.length
      continue
    }

    const nextLen = currentLen + (current.length ? 1 : 0) + line.length
    if (line.trim() === '') {
      current.push(line)
      currentLen = nextLen
      continue
    }

    const isHeadingBreak = HEADING_RE.test(line) && currentLen >= Math.floor(maxChars * 0.4)
    const isParagraphBreak = prevLine.trim() === '' && nextLen > Math.floor(maxChars * 0.75)
    const isOverflow = current.length > 0 && nextLen > maxChars

    if (current.length && (isHeadingBreak || isParagraphBreak || isOverflow)) {
      flush()
    }

    current.push(line)
    currentLen += (current.length > 1 ? 1 : 0) + line.length
  }

  flush()
  return chunks.length ? chunks : [markdown]
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const size = Math.max(1, Math.min(limit, items.length))
  const results = Array.from<R>({ length: items.length })
  let cursor = 0

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await worker(items[idx]!, idx)
    }
  }

  await Promise.all(Array.from({ length: size }, () => next()))
  return results
}
