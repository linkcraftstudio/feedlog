import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryRateLimiter } from '../server/utils/rateLimit'

test('MemoryRateLimiter enforces fixed-window limits', () => {
  const limiter = new MemoryRateLimiter(100, 60_000)
  const opts = { limit: 3, windowSeconds: 60 }

  assert.equal(limiter.check('ip:1.2.3.4', opts, 1000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 2000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 3000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 4000), false)
})

test('MemoryRateLimiter resets count across windows and overwrites in place without leaking keys', () => {
  const limiter = new MemoryRateLimiter(100, 60_000)
  const opts = { limit: 2, windowSeconds: 10 }

  assert.equal(limiter.check('ip:1.2.3.4', opts, 1_000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 2_000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 3_000), false)
  assert.equal(limiter.size, 1)

  // Next 10s bucket resets counter while keeping size at 1.
  assert.equal(limiter.check('ip:1.2.3.4', opts, 11_000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 12_000), true)
  assert.equal(limiter.check('ip:1.2.3.4', opts, 13_000), false)
  assert.equal(limiter.size, 1)
})

test('MemoryRateLimiter prunes expired entries once pruneIntervalMs elapses', () => {
  const limiter = new MemoryRateLimiter(100, 5_000)
  const opts = { limit: 5, windowSeconds: 1 }

  for (let i = 0; i < 20; i++) {
    limiter.check(`ip:${i}`, opts, 100)
  }
  assert.equal(limiter.size, 20)

  // Advance past both window expiry (1000ms) and prune interval (5000ms).
  limiter.check('ip:fresh', opts, 6_000)
  assert.equal(limiter.size, 1)
})

test('MemoryRateLimiter never exceeds maxEntries under a burst of distinct active keys', () => {
  const limiter = new MemoryRateLimiter(5, 60_000)
  const opts = { limit: 2, windowSeconds: 60 }

  for (let i = 0; i < 25; i++) {
    assert.equal(limiter.check(`burst:${i}`, opts, 1_000 + i), true)
    assert.ok(limiter.size <= 5)
  }
  assert.equal(limiter.size, 5)
})
