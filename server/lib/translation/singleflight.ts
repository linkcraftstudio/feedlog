export class Singleflight {
  private readonly inflight = new Map<string, Promise<unknown>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing) return existing as Promise<T>

    const promise = fn().finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key)
      }
    })
    this.inflight.set(key, promise)
    return promise
  }

  get size(): number {
    return this.inflight.size
  }
}
