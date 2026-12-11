import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { Singleflight } from '../server/lib/translation/singleflight'
import {
  computeTranslationHash,
  isBotUserAgent,
  portalWelcomeEntityId,
  readCachedTranslations,
  splitMarkdownChunks,
  translateText,
  translateWithCache,
  type TranslationCacheDb,
} from '../server/lib/translation'
import { applyConversationItemFields, extractConversationItemFields } from '../server/lib/inbox/translation'
import { selectFallbackWindowBatches, selectWindowedBatches } from '../app/utils/viewport-window'
import { hasEnoughProseForDetection, resolveLocaleMismatch } from '../shared/utils/locale-guard'
import { resolveBrandGlossary } from '../shared/utils/multilingual'

test('translation hash, bot UA filter, and zero-dep prose threshold behave as expected', () => {
  const h1 = computeTranslationHash({ title: 'Dark mode', content: 'Please add dark mode' })
  const h2 = computeTranslationHash({ title: 'Dark mode', content: 'Please add dark mode!' })
  assert.notEqual(h1, h2)

  assert.equal(isBotUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), true)
  assert.equal(isBotUserAgent('curl/8.5.0'), true)
  assert.equal(isBotUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'), false)

  assert.equal(hasEnoughProseForDetection('Short', [], 40), false)
  assert.equal(hasEnoughProseForDetection('这是一段超过四十个有效中文字符的帮助文档测试文本，用来确认已经达到触发语言错位检查的最短正文长度门槛。', [], 40), true)
  assert.equal(resolveLocaleMismatch('en', 'zh'), 'zh')
})

test('Singleflight coalesces concurrent identical translation work', async () => {
  const flight = new Singleflight()
  let executions = 0
  const results = await Promise.all([
    flight.run('post:1:zh:hash1', async () => {
      executions++
      await new Promise(resolve => setTimeout(resolve, 15))
      return 'translated'
    }),
    flight.run('post:1:zh:hash1', async () => {
      executions++
      return 'should-not-run'
    }),
  ])
  assert.equal(executions, 1)
  assert.deepEqual(results, ['translated', 'translated'])
})

test('translateWithCache persists cache hits and invalidates on hash change', async () => {
  const client = new PGlite()
  const db = drizzle(client) as unknown as TranslationCacheDb
  const orgId = randomUUID()
  const postId = randomUUID()
  try {
    await client.exec(`
      CREATE TABLE content_translation(
        entity_type varchar(32) NOT NULL,
        entity_id text NOT NULL,
        locale varchar(16) NOT NULL,
        org_id text NOT NULL,
        source_locale varchar(16),
        source_hash varchar(64) NOT NULL,
        status varchar(16) NOT NULL DEFAULT 'ready',
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (entity_type, entity_id, locale)
      );
    `)

    const title = 'ダッシュボードの改善'
    const content = 'フィルターをもっと使いやすくしてほしいです。'
    const hash = computeTranslationHash({ title, content })

    let calls = 0
    const mockJaTranslator = async (input: { fields: Record<string, string> }) => {
      calls++
      return { detectedSourceLocale: 'ja', fields: input.fields }
    }

    const result = await translateWithCache({
      db,
      orgId,
      entityType: 'post',
      items: [{ id: postId, sourceHash: hash, fields: { title, content } }],
      targetLocale: 'ja',
      context: 'Product feedback post',
      translator: mockJaTranslator,
    })
    assert.equal(calls, 1)
    assert.equal(result.get(postId)?.status, 'ready')
    assert.equal(result.get(postId)?.sourceLocale, 'ja')
    assert.equal(result.get(postId)?.payload.title, title)

    // Subsequent call hits content_translation cache without invoking translator
    await translateWithCache({
      db,
      orgId,
      entityType: 'post',
      items: [{ id: postId, sourceHash: hash, fields: { title, content } }],
      targetLocale: 'ja',
      translator: mockJaTranslator,
    })
    assert.equal(calls, 1)

    const cachedHit = await readCachedTranslations(db, 'post', [postId], 'ja', new Map([[postId, hash]]))
    assert.equal(cachedHit.size, 1)

    const staleHash = computeTranslationHash({ title: `${title} v2`, content })
    const cachedMiss = await readCachedTranslations(db, 'post', [postId], 'ja', new Map([[postId, staleHash]]))
    assert.equal(cachedMiss.size, 0)

    // An editor saves a newer version while the old model call is outstanding.
    for (const oldFails of [false, true]) {
      const id = randomUUID()
      let finish!: () => void
      let started!: () => void
      const pending = new Promise<void>(resolve => { finish = resolve })
      const entered = new Promise<void>(resolve => { started = resolve })
      const translate = (value: string, translator: typeof mockJaTranslator) => translateWithCache({
        db, orgId, entityType: 'post', targetLocale: 'ja', translator,
        items: [{ id, fields: { title: value }, sourceHash: computeTranslationHash({ title: value }) }],
      })
      const old = translate('old', async input => {
        started()
        await pending
        if (oldFails) throw Error('old request timed out')
        return mockJaTranslator(input)
      })
      await entered
      await translate('new', mockJaTranslator)
      finish()
      await old
      const hits = await readCachedTranslations(db, 'post', [id], 'ja')
      assert.equal(hits.get(id)?.payload.title, 'new')
    }
  } finally {
    await client.close()
  }
})

test('resolveBrandGlossary freezes custom org name and excludes default placeholder', () => {
  assert.deepEqual(resolveBrandGlossary('Acme Cloud', ['acme cloud', 'Webhook']), ['Acme Cloud', 'Webhook'])
  assert.deepEqual(resolveBrandGlossary('Default', ['Singleflight']), ['Singleflight'])
  assert.deepEqual(resolveBrandGlossary(null), [])
})

test('board, portal_welcome, and conversation_item share content_translation via translateWithCache', async () => {
  const client = new PGlite()
  const db = drizzle(client) as unknown as TranslationCacheDb
  const orgId = randomUUID()
  const boardId = randomUUID()
  const welcomeId = portalWelcomeEntityId(orgId)

  try {
    await client.exec(`
      CREATE TABLE content_translation(
        entity_type varchar(24) NOT NULL,
        entity_id text NOT NULL,
        locale varchar(16) NOT NULL,
        org_id text NOT NULL,
        source_locale varchar(16),
        source_hash varchar(64) NOT NULL,
        status varchar(16) NOT NULL DEFAULT 'ready',
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (entity_type, entity_id, locale)
      );
    `)

    const cachedHash = computeTranslationHash({ p0: 'Hola equipo' })
    await client.query(
      `INSERT INTO content_translation(entity_type, entity_id, locale, org_id, source_locale, source_hash, status, payload)
       VALUES ('conversation_item', 'm_cached', 'zh', 'org1', 'es', $1, 'ready', '{"parts":[{"type":"text","text":"你好团队"}]}'::jsonb)`,
      [cachedHash],
    )

    const mockTranslator = async (input: { targetLocale: string; fields: Record<string, string> }) => ({
      detectedSourceLocale: input.targetLocale,
      fields: input.fields,
    })

    const itemParts = [{ type: 'text' as const, text: 'Hola equipo' }]
    const [boardRes, welcomeRes, convRes] = await Promise.all([
      translateWithCache({
        db,
        orgId,
        entityType: 'board',
        targetLocale: 'ja',
        items: [{
          id: boardId,
          sourceHash: computeTranslationHash({ title: '機能リクエスト', content: '新機能のご要望' }),
          fields: { title: '機能リクエスト', content: '新機能のご要望' },
        }],
        translator: mockTranslator,
      }),
      translateWithCache({
        db,
        orgId,
        entityType: 'portal_welcome',
        targetLocale: 'ja',
        items: [{
          id: welcomeId,
          sourceHash: computeTranslationHash({ title: 'ようこそ', content: 'フィードバックをお寄せください。' }),
          fields: { title: 'ようこそ', content: 'フィードバックをお寄せください。' },
        }],
        translator: mockTranslator,
      }),
      translateWithCache({
        db,
        orgId: 'org1',
        entityType: 'conversation_item',
        targetLocale: 'zh',
        items: [{
          id: 'm_cached',
          sourceHash: cachedHash,
          fields: extractConversationItemFields(itemParts),
          buildPayload: f => ({ parts: applyConversationItemFields(itemParts, f) }),
        }],
        translator: mockTranslator,
      }),
    ])

    assert.equal(boardRes.get(boardId)?.payload.title, '機能リクエスト')
    assert.equal(welcomeRes.get(welcomeId)?.payload.title, 'ようこそ')
    assert.deepEqual(convRes.get('m_cached')?.payload.parts, [{ type: 'text', text: '你好团队' }])
  } finally {
    await client.close()
  }
})

test('splitMarkdownChunks preserves fenced code blocks and round-trips losslessly', () => {
  const shortDoc = '## Short\nJust a quick paragraph.'
  assert.deepEqual(splitMarkdownChunks(shortDoc, 200), [shortDoc])

  const longDoc = [
    '# Overview',
    'Intro paragraph explaining authentication and webhook configuration in detail.',
    '',
    '```bash',
    '# comment inside code block should stay attached to fence',
    'curl -X POST https://example.com/api/webhook \\',
    '  -H "Authorization: Bearer token_value_1234567890"',
    '```',
    '',
    '## Step Two',
    'Second section describing retry policies, signatures, and idempotency keys.',
    '',
    '## Step Three',
    'Final verification checklist with expected HTTP status codes and payloads.',
  ].join('\n')

  const chunks = splitMarkdownChunks(longDoc, 140)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks.join('\n'), longDoc)
  for (const c of chunks) {
    assert.equal((c.match(/```/g)?.length ?? 0) % 2, 0, 'chunk split inside fenced code block')
  }
})

test('translateText chunks long Markdown, applies maxLengths, and short-circuits same-locale', async () => {
  const longBody = [
    '## Part One',
    'This is the opening section with detailed explanation about SSO setup and certificate rotation.',
    '',
    '## Part Two',
    'This is the second section covering callback validation, claims mapping, and role synchronization.',
  ].join('\n')

  const jaCalls: number[] = []
  const res = await translateText({
    sourceLocale: 'en',
    targetLocale: 'ja',
    format: 'markdown',
    maxLengths: { title: 25 },
    chunkChars: 90,
    fields: {
      title: 'Single Sign-On Setup',
      description: 'Configure SAML and OIDC.',
      content: longBody,
    },
    translator: async (input) => {
      jaCalls.push(Object.keys(input.fields).length)
      const mapped: Record<string, string> = {}
      for (const [k, v] of Object.entries(input.fields)) {
        mapped[k] = `[${input.targetLocale}] ${v}`
      }
      return { detectedSourceLocale: 'en', fields: mapped }
    },
  })

  assert.equal(res.detectedSourceLocale, 'en')
  assert.ok(jaCalls.length >= 2)
  assert.equal(res.fields.title?.length, 25)
  assert.ok(res.fields.content?.includes('[ja] ## Part Two'))

  let sameLocaleCalls = 0
  const sameRes = await translateText({
    sourceLocale: 'en',
    targetLocale: 'en-US',
    fields: { text: 'Hello' },
    translator: async () => {
      sameLocaleCalls++
      return { detectedSourceLocale: 'en', fields: { text: 'X' } }
    },
  })
  assert.equal(sameLocaleCalls, 0)
  assert.equal(sameRes.fields.text, 'Hello')
})

test('selectWindowedBatches prioritizes current viewport, then nearest above & below (max 3 batches)', () => {
  const elements = [
    { id: 'far-top', relTop: -900, relBottom: -820 },
    { id: 'above-1', relTop: -300, relBottom: -220 },
    { id: 'above-2', relTop: -120, relBottom: -40 },
    { id: 'cur-1', relTop: 20, relBottom: 100 },
    { id: 'cur-2', relTop: 150, relBottom: 240 },
    { id: 'below-1', relTop: 520, relBottom: 600 },
    { id: 'below-2', relTop: 720, relBottom: 800 },
    { id: 'far-bottom', relTop: 1200, relBottom: 1280 },
  ]

  const batches = selectWindowedBatches(elements, 500, { batchSize: 8, maxBatches: 3 })
  assert.deepEqual(batches, [
    ['cur-1', 'cur-2'],
    ['above-2', 'above-1'],
    ['below-1', 'below-2'],
  ])

  const tailFallback = selectFallbackWindowBatches(['m1', 'm2', 'm3', 'm4', 'm5'], { batchSize: 2, maxBatches: 3 })
  assert.deepEqual(tailFallback, [
    ['m4', 'm5'],
    ['m3', 'm2'],
  ])

  const anchorFallback = selectFallbackWindowBatches(['m1', 'm2', 'm3', 'm4', 'm5'], { anchorId: 'm3', batchSize: 2, maxBatches: 3 })
  assert.deepEqual(anchorFallback, [
    ['m2', 'm3'],
    ['m1'],
    ['m4', 'm5'],
  ])
})
