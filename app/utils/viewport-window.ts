export interface WindowedElementRect {
  id: string
  relTop: number
  relBottom: number
}

function chunkIds(ids: readonly string[], size: number): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += size) {
    out.push(ids.slice(i, i + size))
  }
  return out
}

/**
 * Selects up to `maxBatches` (default 3) translation batches prioritized around
 * the visible scroll viewport:
 *   1. Current viewport items (`relBottom >= 0 && relTop <= vp`)
 *   2. One viewport above (`-vp <= relBottom < 0`, nearest first)
 *   3. One viewport below (`vp < relTop <= 2 * vp`, nearest first)
 */
export function selectWindowedBatches(
  elements: readonly WindowedElementRect[],
  viewportHeight: number,
  options?: { batchSize?: number; maxBatches?: number },
): string[][] {
  if (!elements.length) return []
  const vp = Math.max(viewportHeight, 400)
  const batchSize = Math.max(1, options?.batchSize ?? 8)
  const maxBatches = Math.max(1, options?.maxBatches ?? 3)

  const current: WindowedElementRect[] = []
  const above: WindowedElementRect[] = []
  const below: WindowedElementRect[] = []

  for (const el of elements) {
    if (el.relBottom >= 0 && el.relTop <= vp) {
      current.push(el)
    } else if (el.relTop < 0 && el.relBottom >= -vp) {
      above.push(el)
    } else if (el.relTop > vp && el.relTop <= vp * 2) {
      below.push(el)
    }
  }

  above.sort((a, b) => b.relBottom - a.relBottom)
  below.sort((a, b) => a.relTop - b.relTop)

  const batches: string[][] = []
  if (current.length) {
    for (const c of chunkIds(current.map(e => e.id), batchSize)) {
      if (batches.length >= maxBatches) break
      batches.push(c)
    }
  }
  if (above.length && batches.length < maxBatches) {
    batches.push(above.slice(0, batchSize).map(e => e.id))
  }
  if (below.length && batches.length < maxBatches) {
    batches.push(below.slice(0, batchSize).map(e => e.id))
  }

  return batches.slice(0, maxBatches)
}

/**
 * Index-based fallback used before scroll container geometry is measured
 * (`clientHeight === 0` during initial render/tests).
 */
export function selectFallbackWindowBatches(
  ids: readonly string[],
  options?: { anchorId?: string | null; batchSize?: number; maxBatches?: number; preferHead?: boolean },
): string[][] {
  if (!ids.length) return []
  const batchSize = Math.max(1, options?.batchSize ?? 8)
  const maxBatches = Math.max(1, options?.maxBatches ?? 3)

  if (options?.anchorId) {
    const idx = ids.indexOf(options.anchorId)
    if (idx !== -1) {
      const half = Math.floor(batchSize / 2)
      const curStart = Math.max(0, idx - half)
      const curEnd = Math.min(ids.length, curStart + batchSize)
      const current = ids.slice(curStart, curEnd)
      const aboveStart = Math.max(0, curStart - batchSize)
      const above = ids.slice(aboveStart, curStart).reverse()
      const below = ids.slice(curEnd, curEnd + batchSize)

      const out = [current]
      if (above.length && out.length < maxBatches) out.push(above)
      if (below.length && out.length < maxBatches) out.push(below)
      return out.slice(0, maxBatches)
    }
  }

  if (options?.preferHead) {
    return chunkIds(ids.slice(0, batchSize * Math.min(2, maxBatches)), batchSize).slice(0, maxBatches)
  }

  const tailStart = Math.max(0, ids.length - batchSize)
  const current = ids.slice(tailStart)
  const aboveStart = Math.max(0, tailStart - batchSize)
  const above = ids.slice(aboveStart, tailStart).reverse()
  const out = [current]
  if (above.length && out.length < maxBatches) out.push(above)
  return out.slice(0, maxBatches)
}
