interface RateLimitBucket {
  bucket: number
  count: number
  expiresAt: number
}

export interface RateLimitOptions {
  limit: number
  windowSeconds: number
  failClosed?: boolean
}

export class MemoryRateLimiter {
  private readonly entries = new Map<string, RateLimitBucket>()
  private lastPruneAt = 0

  constructor(
    private readonly maxEntries = 10_000,
    private readonly pruneIntervalMs = 60_000,
  ) {}

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
    this.lastPruneAt = 0
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key)
      }
    }
    this.lastPruneAt = now
  }

  check(key: string, opts: Pick<RateLimitOptions, 'limit' | 'windowSeconds'>, now = Date.now()): boolean {
    const windowMs = opts.windowSeconds * 1000
    const bucket = Math.floor(now / windowMs)
    const expiresAt = (bucket + 1) * windowMs
    const existing = this.entries.get(key)

    if (now - this.lastPruneAt >= this.pruneIntervalMs || (!existing && this.entries.size >= this.maxEntries)) {
      this.pruneExpired(now)
    }

    if (!existing && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }

    const count = existing && existing.bucket === bucket ? existing.count + 1 : 1
    // Re-insert so active keys move to the tail and eviction drops the stalest key first.
    if (existing) this.entries.delete(key)
    this.entries.set(key, { bucket, count, expiresAt })
    return count <= opts.limit
  }
}

const memoryLimiter = new MemoryRateLimiter()

// Best-effort fixed-window limiter over Nitro storage. Scope depends on the
// mounted storage driver; read/write increments are not atomic. Returns
// true if the caller is WITHIN the limit, false once the window is exhausted.
export async function checkRateLimit(
  key: string,
  opts: RateLimitOptions,
): Promise<boolean> {
  try {
    const rootStorage = useStorage() as { getMount?: (key: string) => { driver?: { name?: string } } }
    if (rootStorage.getMount?.('ratelimit')?.driver?.name === 'memory') {
      return memoryLimiter.check(key, opts)
    }

    const storage = useStorage('ratelimit')
    const windowMs = opts.windowSeconds * 1000
    const bucket = Math.floor(Date.now() / windowMs)
    const storeKey = `${key}:${bucket}`
    const count = ((await storage.getItem<number>(storeKey)) ?? 0) + 1
    // ttl lets KV-style drivers GC old buckets; memory driver path is handled above.
    await storage.setItem(storeKey, count, { ttl: opts.windowSeconds + 5 })
    return count <= opts.limit
  }
  catch {
    // Search stays available when the counter store errors. Callers that must
    // not run without a counter pass failClosed.
    return !opts.failClosed
  }
}
