import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toolRecord, writeResult } from '../server/mcp/output'

test('MCP output uses UTC dates and absolute media URLs without rewriting arbitrary metadata', () => {
  const result = toolRecord({
    createdAt: new Date('2026-01-01T08:00:00-07:00'),
    author: { image: '/api/files/avatar.png' },
    cover: 'https://cdn.example.com/cover.png',
    metadata: { editorSettings: { fontSize: 14 } },
    items: [{ postId: 'feedback-id', type: 'mergedPost', metadata: { merged_post_id: 'child-id' } }],
  }, 'https://portal.example.com')
  assert.deepEqual(result, {
    created_at: '2026-01-01T15:00:00.000Z',
    author: { image: 'https://portal.example.com/api/files/avatar.png' },
    cover: 'https://cdn.example.com/cover.png',
    metadata: { editorSettings: { fontSize: 14 } },
    items: [{ feedback_id: 'feedback-id', type: 'feedback_merged', metadata: { merged_feedback_id: 'child-id' } }],
  })
})

test('new database fields do not automatically become MCP write result fields', () => {
  assert.deepEqual(writeResult({ id: 'article-id', content: 'Long body', tsv: 'Search index', futurePrivateField: 'private', warnings: [{ code: 'HELP_CENTER_DISABLED' }] }, 'help_article'), {
    id: 'article-id', warnings: [{ code: 'HELP_CENTER_DISABLED' }],
  })
  assert.deepEqual(writeResult({
    organization_id: 'org-1', id: 'conv-1', status: 'pending', priority: 'high', takeoverPending: false,
    lastSeq: 4, customerReadSeq: 2, unread: true, internalSecret: 'hidden',
  }, 'inbox_conversation'), {
    organization_id: 'org-1', id: 'conv-1', status: 'pending', priority: 'high', takeoverPending: false, lastSeq: 4,
  })
  assert.deepEqual(writeResult({
    organization_id: 'org-1', id: 'cmd:1', conversationId: 'conv-1', seq: 5, authorType: 'staff',
    content: { parts: [{ type: 'text', text: 'Hello' }] }, conversationStatus: 'pending', requestHash: 'secret-hash',
  }, 'inbox_message'), {
    organization_id: 'org-1', id: 'cmd:1', conversationId: 'conv-1', seq: 5, authorType: 'staff',
    content: { parts: [{ type: 'text', text: 'Hello' }] }, conversationStatus: 'pending',
  })
  assert.deepEqual(toolRecord({ metadata: 'Free-form value' }), { metadata: 'Free-form value' })
})

test('MCP inbox timeline projection converts nested part keys and avatar paths', () => {
  const projected = toolRecord({
    id: 'note:1',
    conversationId: 'conv-1',
    authorType: 'internal_note',
    author: { id: 'u-1', name: 'Alice', image: '/api/files/alice.png', isAnonymous: false },
    content: { parts: [{ type: 'text', text: 'Check @Bob', mentions: [{ userId: 'u-2', name: 'Bob' }] }] },
    createdAt: new Date('2026-02-01T10:00:00Z'),
  }, 'https://portal.example.com')
  assert.deepEqual(projected, {
    id: 'note:1',
    conversation_id: 'conv-1',
    author_type: 'internal_note',
    author: { id: 'u-1', name: 'Alice', image: 'https://portal.example.com/api/files/alice.png', is_anonymous: false },
    content: { parts: [{ type: 'text', text: 'Check @Bob', mentions: [{ user_id: 'u-2', name: 'Bob' }] }] },
    created_at: '2026-02-01T10:00:00.000Z',
  })
})
