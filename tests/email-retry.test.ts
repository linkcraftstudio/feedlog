import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { RESEND_RETRY, resendRetryDelay } from '../server/utils/email'

// Resend allows 10 requests a second per team. A status email to a post with
// 58 followers sent 10, got 429 for the rest of that second, sent 10 more, and
// lost 38 emails (2026-12-01).

test('retries only a 429, three times', () => {
  assert.equal(RESEND_RETRY.retry, 3)
  assert.deepEqual(RESEND_RETRY.retryStatusCodes, [429])
})

test('waits as long as Retry-After asks, from 1 to 5 seconds', () => {
  assert.equal(resendRetryDelay('1'), 1000)
  assert.equal(resendRetryDelay('2'), 2000)
  assert.equal(resendRetryDelay('30'), 5000)
  assert.equal(resendRetryDelay(null), 1000)
  assert.equal(resendRetryDelay(undefined), 1000)
  assert.equal(resendRetryDelay('0'), 1000)
  assert.equal(resendRetryDelay('soon'), 1000)
})

test('reads Retry-After from the 429 answer', () => {
  const headers = new Headers({ 'retry-after': '2' })
  assert.equal(RESEND_RETRY.retryDelay({ response: { headers } }), 2000)
  assert.equal(RESEND_RETRY.retryDelay({}), 1000)
})
