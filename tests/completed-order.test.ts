import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { roadmapColumnSort, statusChangeFields } from '../shared/utils/status-change'

// The Completed column lists the most recently completed requests first. It
// ordered by creation date, so an old request completed today sat behind
// "load more".

test('a status change stamps the time; any other edit does not', () => {
  const now = new Date('2026-12-01T17:21:11Z')
  assert.deepEqual(statusChangeFields('in_progress', 'done', now), { statusChangedAt: now })
  assert.deepEqual(statusChangeFields('done', 'done', now), {})
  assert.deepEqual(statusChangeFields('open', undefined, now), {})
})

test('only the Completed column orders by the status change', () => {
  assert.equal(roadmapColumnSort('done'), 'statusChanged')
  assert.equal(roadmapColumnSort('planned'), 'createdAt')
  assert.equal(roadmapColumnSort('in_progress'), 'createdAt')
})

test('the roadmap, the post list and the update use the status change', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const queries = read('../server/services/feedback-web-queries.ts')
  assert.match(queries, /roadmapColumnSort\(status\) === 'statusChanged'/)
  assert.match(queries, /sort === 'statusChanged'/)
  assert.match(read('../server/services/feedback.ts'), /statusChangeFields\(existing\.status, input\.status/)
  assert.match(read('../app/components/roadmap/RoadmapKanban.vue'), /sort: roadmapColumnSort\(status\)/)
  assert.match(read('../server/db/schemas/index.ts'), /statusChangedAt: timestamp\('status_changed_at'/)
})
