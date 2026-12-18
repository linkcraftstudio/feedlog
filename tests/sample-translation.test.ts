import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { SUPPORTED_LOCALE_CODES, type LocaleCode } from '../shared/constants/locales'
import {
  SAMPLE_PREFIX,
  SAMPLE_PREFIX_BY_LOCALE,
  applyLocalizedSamplePrefix,
  hasSamplePrefix,
  localizedSamplePrefix,
  stripKnownSamplePrefix,
} from '../shared/utils/sample-prefix'
import { generateExcerpt } from '../shared/utils/markdown'
import { SAMPLE_CONVERSATIONS, SAMPLE_FEEDBACK } from '../server/lib/onboarding/sample-content'
import sampleTranslations from '../server/lib/onboarding/sample-translations.json'
import {
  computeTranslationHash,
  fillStaticSamplePostTranslations,
  protectMarkdown,
  readCachedTranslations,
  resolveStaticSampleTranslation,
  restoreMarkdown,
  translateFields,
  translateWithCache,
  type CachedTranslationEntry,
  type TranslationCacheDb,
} from '../server/lib/translation'
import { translateConversationItems } from '../server/lib/inbox/translation'
import { listConversations, readInbox } from '../server/lib/inbox/queries'
import type { InboxRuntime } from '../server/lib/inbox/service'
import { listInput, pageInput } from '../shared/inbox/schemas'

async function createTranslationDb() {
  const client = new PGlite()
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
  return {
    client,
    db: drizzle(client) as unknown as TranslationCacheDb,
  }
}

test('sample-translations.json covers all sample feedback and conversation messages across all 12 locales', () => {
  const expectedLocales = [...SUPPORTED_LOCALE_CODES].sort()

  // Verify every SAMPLE_FEEDBACK entry exists and matches verbatim in English
  for (const feedback of SAMPLE_FEEDBACK) {
    const entry = sampleTranslations.feedback[feedback.key]
    assert.ok(entry, `Missing feedback translation entry for key "${feedback.key}"`)
    assert.deepEqual(Object.keys(entry).sort(), expectedLocales)
    assert.equal(entry.en.title, feedback.title)
    assert.equal(entry.en.content, feedback.content)

    for (const locale of SUPPORTED_LOCALE_CODES) {
      const locEntry = entry[locale]
      assert.ok(
        locEntry.title.startsWith(SAMPLE_PREFIX_BY_LOCALE[locale]),
        `Feedback "${feedback.key}" (${locale}) title should start with "${SAMPLE_PREFIX_BY_LOCALE[locale]}", got "${locEntry.title}"`,
      )
      assert.ok(locEntry.content.trim().length > 0)
    }
  }

  // Verify every customer/agent message in SAMPLE_CONVERSATIONS exists verbatim in English
  const messageEntries = Object.values(sampleTranslations.messages) as Record<LocaleCode, string>[]
  const byEnglish = new Map(messageEntries.map(entry => [entry.en, entry]))

  let totalTextSteps = 0
  for (const conv of SAMPLE_CONVERSATIONS) {
    for (const step of conv.steps) {
      if (step.kind !== 'customer' && step.kind !== 'agent') continue
      totalTextSteps++
      const entry = byEnglish.get(step.text)
      assert.ok(entry, `Missing message translation for: ${step.text}`)
      assert.deepEqual(Object.keys(entry).sort(), expectedLocales)
      for (const locale of SUPPORTED_LOCALE_CODES) {
        assert.ok(entry[locale].trim().length > 0, `Empty translation for ${locale}: ${step.text}`)
      }
    }
  }
  assert.equal(totalTextSteps, 14)
})

test('applyLocalizedSamplePrefix localizes Inbox sample prefixes, avoids double-prefixing, and truncates cleanly', () => {
  const originalTitle = '[Sample] How long does a refund take to show up on my card?'
  const zhLine = '退款需要多久才能显示在我的银行卡账单上？'

  assert.equal(hasSamplePrefix(originalTitle), true)
  assert.equal(hasSamplePrefix('Normal title'), false)
  assert.equal(localizedSamplePrefix('zh'), '[示例] ')
  assert.equal(localizedSamplePrefix('zh-TW'), '[範例] ')
  assert.equal(localizedSamplePrefix('ja'), '[サンプル] ')
  assert.equal(localizedSamplePrefix('en'), SAMPLE_PREFIX)
  assert.equal(localizedSamplePrefix('ar'), SAMPLE_PREFIX)
  assert.equal(localizedSamplePrefix('th'), SAMPLE_PREFIX)

  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, zhLine, 'zh', 120),
    '[示例] 退款需要多久才能显示在我的银行卡账单上？',
  )
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, '退款需要多久才會顯示在我的信用卡帳單上？', 'zh-TW', 120),
    '[範例] 退款需要多久才會顯示在我的信用卡帳單上？',
  )
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, '返金がカード明細に反映されるまでどのくらいかかりますか？', 'ja', 120),
    '[サンプル] 返金がカード明細に反映されるまでどのくらいかかりますか？',
  )
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, 'How long does a refund take to show up on my card?', 'en', 120),
    '[Sample] How long does a refund take to show up on my card?',
  )
  // Unsupported locale falls back to [Sample]
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, 'คืนเงินใช้เวลานานแค่ไหน?', 'th', 120),
    '[Sample] คืนเงินใช้เวลานานแค่ไหน?',
  )

  // Avoid double-prefixing when translated text already carries [Sample] or localized prefix
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, '[Sample] 退款需要多久？', 'zh', 120),
    '[示例] 退款需要多久？',
  )
  assert.equal(
    applyLocalizedSamplePrefix(originalTitle, '[示例] 退款需要多久？', 'zh', 120),
    '[示例] 退款需要多久？',
  )
  assert.equal(stripKnownSamplePrefix('[サンプル]テスト'), 'テスト')

  // Non-sample text is left untouched, while still enforcing maxLength cleanly without double ellipsis
  assert.equal(applyLocalizedSamplePrefix('Normal title', zhLine, 'zh', 120), zhLine)
  const longText = `${'a'.repeat(130)}…`
  const truncated = applyLocalizedSamplePrefix('Normal title', longText, 'zh', 120)
  assert.equal(truncated.length, 121)
  assert.ok(truncated.endsWith('…'))
  assert.ok(!truncated.endsWith('……'))

  const longSample = applyLocalizedSamplePrefix(originalTitle, '字'.repeat(130), 'zh', 120)
  assert.ok(longSample.startsWith('[示例] '))
  assert.equal(longSample.length, 121)
  assert.ok(!longSample.endsWith('……'))
})

test('protectMarkdown protects leading [Sample], localizes when requested, and ignores links/code', () => {
  // Without samplePrefixLocale (e.g. rewrite.ts): preserves [Sample] verbatim
  const verbatim = protectMarkdown('[Sample] Export reports to CSV')
  assert.equal(verbatim.masked, '[[FL_KEEP_0]] Export reports to CSV')
  assert.deepEqual(verbatim.tokens, ['[Sample]'])
  assert.deepEqual(restoreMarkdown(verbatim.masked, verbatim.tokens), {
    text: '[Sample] Export reports to CSV',
    intact: true,
  })

  // With samplePrefixLocale: localizes [Sample] per target locale
  for (const [locale, expectedTag] of [
    ['zh', '[示例]'],
    ['zh-TW', '[範例]'],
    ['ja', '[サンプル]'],
    ['ko', '[샘플]'],
    ['th', '[Sample]'],
  ] as const) {
    const p = protectMarkdown('[Sample] Custom edited title', { samplePrefixLocale: locale })
    assert.equal(p.masked, '[[FL_KEEP_0]] Custom edited title')
    assert.deepEqual(p.tokens, [expectedTag])
    const restored = restoreMarkdown('[[FL_KEEP_0]] Translated', p.tokens)
    assert.equal(restored.intact, true)
    assert.equal(restored.text, `${expectedTag} Translated`)
  }

  // Does NOT touch Markdown links or inline code
  const link = protectMarkdown('[Sample](https://example.com) guide')
  assert.ok(link.masked.startsWith('[Sample]([[FL_KEEP_0]])'))
  assert.equal(restoreMarkdown(link.masked, link.tokens).text, '[Sample](https://example.com) guide')

  const code = protectMarkdown('`[Sample]` marker')
  assert.equal(code.masked, '[[FL_KEEP_0]] marker')
  assert.deepEqual(code.tokens, ['`[Sample]`'])
})

test('translateFields restores localized [Sample] and normalizes spacing when LLM drops CJK space', async () => {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content: string }>
    }
    const userPayload = JSON.parse(body.messages[1]!.content) as { fields: Record<string, string> }
    assert.equal(userPayload.fields.title, '[[FL_KEEP_0]] Custom edited title')

    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: JSON.stringify({
            detectedSourceLocale: 'en',
            fields: { title: '[[FL_KEEP_0]]自定义修改后的标题' },
          }),
        },
        finish_reason: 'stop',
      }],
    }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const prevKey = process.env.TRANSLATION_API_KEY
  const prevBase = process.env.TRANSLATION_BASE_URL
  process.env.TRANSLATION_API_KEY = 'test-key'
  process.env.TRANSLATION_BASE_URL = `http://127.0.0.1:${address.port}/v1`

  try {
    const result = await translateFields({
      fields: { title: '[Sample] Custom edited title' },
      targetLocale: 'zh',
    })
    assert.equal(result.detectedSourceLocale, 'en')
    assert.equal(result.fields.title, '[示例] 自定义修改后的标题')
  } finally {
    if (prevKey === undefined) delete process.env.TRANSLATION_API_KEY
    else process.env.TRANSLATION_API_KEY = prevKey
    if (prevBase === undefined) delete process.env.TRANSLATION_BASE_URL
    else process.env.TRANSLATION_BASE_URL = prevBase
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('translateWithCache and translateConversationItems resolve sample data with zero LLM calls and fall back on edits or unsupported locales', async () => {
  const { client, db } = await createTranslationDb()
  const orgId = randomUUID()
  const prevApiKey = process.env.TRANSLATION_API_KEY
  const prevOpenAiKey = process.env.OPENAI_API_KEY
  delete process.env.TRANSLATION_API_KEY
  delete process.env.OPENAI_API_KEY

  try {
    // 1. Sample Feedback post -> zh, ja, en with 0 translator calls (even with no API key)
    const samplePost = SAMPLE_FEEDBACK[0]!
    const postId = randomUUID()
    const postHash = computeTranslationHash({ title: samplePost.title, content: samplePost.content })
    let translatorCalls = 0
    const spyTranslator = async (input: { fields: Record<string, string> }) => {
      translatorCalls++
      return {
        detectedSourceLocale: 'en',
        fields: Object.fromEntries(Object.entries(input.fields).map(([k, v]) => [k, `LLM:${v}`])),
      }
    }

    for (const locale of ['zh', 'ja', 'en'] as const) {
      const res = await translateWithCache({
        db,
        orgId,
        entityType: 'post',
        targetLocale: locale,
        translator: spyTranslator,
        items: [{
          id: postId,
          sourceHash: postHash,
          fields: {
            title: samplePost.title,
            content: samplePost.content,
            excerpt: generateExcerpt(samplePost.content),
          },
          buildPayload: f => ({
            title: f.title,
            content: f.content,
            excerpt: f.excerpt ?? (f.content ? generateExcerpt(f.content) : null),
          }),
        }],
      })
      const entry = res.get(postId)
      assert.equal(entry?.status, 'ready')
      assert.equal(entry?.sourceLocale, 'en')
      assert.equal(entry?.payload.title, sampleTranslations.feedback.csvExport[locale].title)
      assert.equal(entry?.payload.content, sampleTranslations.feedback.csvExport[locale].content)
      assert.equal(entry?.payload.excerpt, generateExcerpt(sampleTranslations.feedback.csvExport[locale].content))
    }
    assert.equal(translatorCalls, 0)

    // Persisted in content_translation for subsequent reads
    const cachedZh = await readCachedTranslations(db, 'post', [postId], 'zh', new Map([[postId, postHash]]))
    assert.equal(cachedZh.get(postId)?.payload.title, sampleTranslations.feedback.csvExport.zh.title)

    // 2. Sample conversation_item via translateConversationItems (preserves structured non-text parts, 0 LLM calls, no API key)
    const itemId = randomUUID()
    const agentStep = SAMPLE_CONVERSATIONS[1]!.steps[1]!
    assert.equal(agentStep.kind, 'agent')
    const convRes = await translateConversationItems({
      db,
      orgId,
      targetLocale: 'zh',
      rows: [{
        id: itemId,
        content: {
          parts: [
            { type: 'text', text: agentStep.text },
            {
              type: 'article_reference',
              articles: [{ article_id: 'art-1', slug: 's-reports', title: '[Sample] Share and export reports' }],
            },
          ],
        },
      }],
    })
    const convEntry = convRes.get(itemId)
    assert.equal(convEntry?.status, 'ready')
    assert.equal(convEntry?.sourceLocale, 'en')
    assert.equal(convEntry?.payload.parts?.[0]?.type, 'text')
    assert.equal(
      convEntry?.payload.parts?.[0]?.type === 'text' ? convEntry.payload.parts[0].text : '',
      sampleTranslations.messages.daniel_2.zh,
    )
    assert.equal(convEntry?.payload.parts?.[1]?.type, 'article_reference')

    // 3. Edited sample post misses static dictionary and falls through to normal translator
    const editedTitle = `${samplePost.title} (edited)`
    const editedId = randomUUID()
    const editedRes = await translateWithCache({
      db,
      orgId,
      entityType: 'post',
      targetLocale: 'zh',
      translator: spyTranslator,
      items: [{
        id: editedId,
        sourceHash: computeTranslationHash({ title: editedTitle, content: samplePost.content }),
        fields: { title: editedTitle, content: samplePost.content },
      }],
    })
    assert.equal(translatorCalls, 1)
    assert.equal(editedRes.get(editedId)?.payload.title, `LLM:${editedTitle}`)

    // 4. Unsupported target locale (outside 12 UI locales) falls through to normal translator
    const thId = randomUUID()
    const thRes = await translateWithCache({
      db,
      orgId,
      entityType: 'post',
      targetLocale: 'th',
      translator: spyTranslator,
      items: [{
        id: thId,
        sourceHash: postHash,
        fields: { title: samplePost.title, content: samplePost.content },
      }],
    })
    assert.equal(translatorCalls, 2)
    assert.equal(thRes.get(thId)?.payload.title, `LLM:${samplePost.title}`)

    // Direct lookup sanity check for other entity types
    assert.equal(resolveStaticSampleTranslation('board', { title: 'Feature Requests' }, 'zh'), null)
  } finally {
    if (prevApiKey === undefined) delete process.env.TRANSLATION_API_KEY
    else process.env.TRANSLATION_API_KEY = prevApiKey
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAiKey
    await client.close()
  }
})

test('listConversations and readInbox serve sample translations on first read without translate=1, while ignoring non-sample conversations and honoring DB cache', async () => {
  const db = new PGlite()
  const pool = {
    query: (text: string, params?: unknown[]) => db.query(text, params),
    connect: async () => ({
      query: (text: string, params?: unknown[]) => db.query(text, params),
      release() {},
    }),
  }
  const runtime = { pool } as unknown as InboxRuntime
  const orgId = 'org-sample-read'
  const sampleConvId = '22222222-2222-4222-8222-222222222222'
  const normalConvId = '33333333-3333-4333-8333-333333333333'

  try {
    await db.exec(`
      CREATE TABLE organization (id text PRIMARY KEY, name text, metadata text);
      CREATE TABLE "user" (id text PRIMARY KEY, name text, email text, image text, locale varchar(16), is_anonymous boolean DEFAULT false);
      CREATE TABLE member (id text PRIMARY KEY, organization_id text, user_id text, role text);
      CREATE TABLE member_preference (member_id text PRIMARY KEY, locale varchar(16));
      CREATE TABLE conversation (
        id uuid PRIMARY KEY,
        org_id text NOT NULL,
        user_id text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        priority int NOT NULL DEFAULT 0,
        assignee_user_id text,
        state_due_at timestamptz,
        waiting_since timestamptz,
        title text,
        preview_text text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        last_seq bigint NOT NULL DEFAULT 0,
        last_message_at timestamptz NOT NULL DEFAULT now(),
        staff_activity_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE conversation_item (
        id text PRIMARY KEY,
        conversation_id uuid NOT NULL,
        seq bigint NOT NULL,
        author_type text NOT NULL,
        author_user_id text,
        content jsonb NOT NULL,
        context jsonb,
        agent_run_id text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE agent_run (id text PRIMARY KEY, conversation_id uuid NOT NULL, trigger_item_id text, status text NOT NULL, takeover_requested_at timestamptz);
      CREATE TABLE scheduled_task (id text PRIMARY KEY, kind text, ref_id uuid, item_id text, status text, result text, manual_retry boolean DEFAULT false, delivery_mode text);
      CREATE TABLE inbox_read (org_id text, conversation_id uuid, user_id text, last_read_seq bigint DEFAULT 0);
      CREATE TABLE inbox_mention (id text PRIMARY KEY, org_id text, conversation_id uuid, mentioned_user_id text, read_at timestamptz);
      CREATE TABLE content_translation (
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

    await db.query("INSERT INTO organization VALUES ($1, 'Acme', '{}')", [orgId])
    await db.query("INSERT INTO \"user\"(id,name,email,is_anonymous) VALUES ('u-emma','Emma Chen','emma@sample.invalid',false), ('u-real','Alice','alice@example.com',false)")

    // Sample conversation with [Sample] title and two Emma messages
    await db.query(
      `INSERT INTO conversation(id,org_id,user_id,status,title,preview_text,last_seq)
       VALUES ($1,$2,'u-emma','open',$3,$4,2)`,
      [
        sampleConvId,
        orgId,
        '[Sample] How long does a refund take to show up on my card?',
        '[Sample] Both charges are on the same day and for the same amount. The invoice numbers end in 1042 and 1043.',
      ],
    )
    await db.query(
      `INSERT INTO conversation_item(id,conversation_id,seq,author_type,author_user_id,content) VALUES
       ('item-emma-1',$1,1,'customer','u-emma',$2::jsonb),
       ('item-emma-2',$1,2,'customer','u-emma',$3::jsonb)`,
      [
        sampleConvId,
        JSON.stringify({ parts: [{ type: 'text', text: sampleTranslations.messages.emma_1.en }] }),
        JSON.stringify({ parts: [{ type: 'text', text: sampleTranslations.messages.emma_4.en }] }),
      ],
    )

    // Non-sample conversation whose customer happens to send "Perfect, thanks!"
    await db.query(
      `INSERT INTO conversation(id,org_id,user_id,status,title,preview_text,last_seq)
       VALUES ($1,$2,'u-real','open','Real billing question','Perfect, thanks!',1)`,
      [normalConvId, orgId],
    )
    await db.query(
      `INSERT INTO conversation_item(id,conversation_id,seq,author_type,author_user_id,content)
       VALUES ('item-real-1',$1,1,'customer','u-real',$2::jsonb)`,
      [normalConvId, JSON.stringify({ parts: [{ type: 'text', text: 'Perfect, thanks!' }] })],
    )

    // 1. First read (translate: false, empty content_translation) for Japanese
    const listed = await listConversations(runtime, orgId, listInput.parse({ queue: 'all', status: 'all', locale: 'ja' }))
    const sampleRow = listed.items.find(r => r.id === sampleConvId)
    const normalRow = listed.items.find(r => r.id === normalConvId)

    assert.equal(sampleRow?.translatedPreview, sampleTranslations.messages.emma_4.ja)
    assert.equal(sampleRow?.translatedPreviewLocale, 'ja')
    assert.equal(sampleRow?.customerLocale, 'en')
    // Non-sample conversation must NOT be matched by static sample lookup
    assert.equal(normalRow?.translatedPreview, null)
    assert.equal(normalRow?.translatedPreviewLocale, undefined)

    const sampleDetail = await readInbox(runtime, orgId, sampleConvId, pageInput.parse({ locale: 'ja' }))
    assert.equal(sampleDetail.conversation.customerLocale, 'en')
    assert.equal(sampleDetail.items[0]?.translation?.locale, 'ja')
    assert.equal(sampleDetail.items[0]?.translation?.sourceLocale, 'en')
    assert.equal(
      (sampleDetail.items[0]?.translation?.translatedParts as Array<{ type: string; text?: string }>)?.[0]?.text,
      sampleTranslations.messages.emma_1.ja,
    )
    assert.equal(
      (sampleDetail.items[1]?.translation?.translatedParts as Array<{ type: string; text?: string }>)?.[0]?.text,
      sampleTranslations.messages.emma_4.ja,
    )

    const normalDetail = await readInbox(runtime, orgId, normalConvId, pageInput.parse({ locale: 'ja' }))
    assert.equal(normalDetail.items[0]?.translation, null)

    // 2. Existing DB cache row wins over static sample dictionary
    await db.query(
      `INSERT INTO content_translation(entity_type,entity_id,locale,org_id,source_locale,source_hash,status,payload)
       VALUES ('conversation_item','item-emma-1','ja',$1,'en','hash','ready',$2::jsonb)`,
      [orgId, JSON.stringify({ parts: [{ type: 'text', text: 'DBキャッシュ優先テスト' }] })],
    )
    const cachedDetail = await readInbox(runtime, orgId, sampleConvId, pageInput.parse({ locale: 'ja' }))
    assert.equal(
      (cachedDetail.items[0]?.translation?.translatedParts as Array<{ type: string; text?: string }>)?.[0]?.text,
      'DBキャッシュ優先テスト',
    )
  } finally {
    await db.close()
  }
})

test('fillStaticSamplePostTranslations populates uncached sample posts, preserves DB cache, and ignores non-sample posts', () => {
  const samplePost1 = SAMPLE_FEEDBACK[0]!
  const samplePost2 = SAMPLE_FEEDBACK[1]!
  const cached = new Map<string, CachedTranslationEntry>([
    ['p1', { status: 'ready', sourceLocale: 'en', payload: { title: 'DB 缓存标题', content: 'DB 缓存正文' } }],
  ])

  const filled = fillStaticSamplePostTranslations(
    cached,
    [
      { id: 'p1', title: samplePost1.title, content: samplePost1.content },
      { id: 'p2', title: samplePost2.title, content: samplePost2.content },
      { id: 'p3', title: 'Normal user feedback', content: 'Please add SSO' },
    ],
    'ja',
  )

  // Existing DB cache wins
  assert.equal(filled.get('p1')?.payload.title, 'DB 缓存标题')
  // Uncached sample post filled instantaneously
  assert.equal(filled.get('p2')?.status, 'ready')
  assert.equal(filled.get('p2')?.sourceLocale, 'en')
  assert.equal(filled.get('p2')?.payload.title, sampleTranslations.feedback.lateEmails.ja.title)
  assert.equal(filled.get('p2')?.payload.excerpt, generateExcerpt(sampleTranslations.feedback.lateEmails.ja.content))
  // Normal post untouched
  assert.equal(filled.has('p3'), false)
})
