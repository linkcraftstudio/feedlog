import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite/vector'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import type { Pool } from 'pg'
import { searchHelpArticles } from '../server/lib/agent/help-search'
import { HELP_EMBEDDING_MODEL, HELP_INDEX_VERSION } from '../server/lib/help-search/embedding'
import { indexNextHelpArticle } from '../server/lib/help-search/indexer'
import { queueHelpIndex } from '../server/lib/help-search/jobs'
import { searchHelpVectors } from '../server/lib/help-search/vector-search'
import {
  computeTranslationHash,
  translateFields,
  translateWithCache,
  TranslationError,
} from '../server/lib/translation'
import {
  buildHelpExcerpt,
  buildHelpTsQuery,
  helpHighlightRanges,
  splitHelpQuery,
} from '../server/utils/help-search'
import { CJK_RANGE } from '../shared/constants/help'
import { stripMarkdown } from '../shared/utils/markdown'
import { resolveMultilingual } from '../shared/utils/multilingual'
import { parseAcceptLanguage, resolvePortalLocaleRedirect } from '../shared/utils/portal-locale'
import { resolveWidgetLocale } from '../shared/utils/widget-locale'

const CJK_CHAR = new RegExp(`[${CJK_RANGE}]`)

function localCjkBigrams(text: string): string {
  const out: string[] = []
  for (let i = 0; i < text.length - 1; i++) {
    if (CJK_CHAR.test(text[i]!) && CJK_CHAR.test(text[i + 1]!)) out.push(text.slice(i, i + 2))
  }
  return out.join(' ')
}

function buildLocalHelpTsv(title: string, description: string | null, content: string) {
  const body = stripMarkdown(content)
  const desc = description ?? ''
  return sql`
    setweight(to_tsvector('english', ${title}), 'A') || setweight(to_tsvector('simple', ${localCjkBigrams(title)}), 'A') ||
    setweight(to_tsvector('english', ${desc}), 'B') || setweight(to_tsvector('simple', ${localCjkBigrams(desc)}), 'B') ||
    setweight(to_tsvector('english', ${body}), 'C') || setweight(to_tsvector('simple', ${localCjkBigrams(body)}), 'C')
  `
}

test('multilingual FTS tokenizes, matches, and highlights Japanese Kana, Korean, Russian, and accented Latin queries', async () => {
  const client = new PGlite()
  const dialect = new PgDialect()

  const cases = [
    {
      locale: 'ja',
      title: 'パスワードリセットとSSOログイン',
      content: '管理画面からパスワードを再設定し、SSOログインを有効にします。',
      query: 'パスワード',
      highlightTarget: 'パスワード',
    },
    {
      locale: 'ja-mixed',
      title: 'SSOログイン設定ガイド',
      content: 'SAML 2.0 を使ってSSOログインを構成します。',
      query: 'SSO ログイン',
      highlightTarget: 'ログイン',
    },
    {
      locale: 'ko',
      title: '비밀번호 재설정 가이드',
      content: '계정 설정에서 비밀번호를 안전하게 변경할 수 있습니다.',
      query: '비밀번호',
      highlightTarget: '비밀번호',
    },
    {
      locale: 'ru',
      title: 'Сброс пароля и вход',
      content: 'Чтобы сбросить пароль, откройте настройки безопасности.',
      query: 'пароль',
      highlightTarget: 'пароль',
    },
    {
      locale: 'de',
      title: 'Änderungen an den Kontoeinstellungen',
      content: 'Speichern Sie alle Änderungen direkt im Arbeitsbereich.',
      query: 'änderungen',
      highlightTarget: 'Änderungen',
    },
    {
      locale: 'fr',
      title: 'Paramètres de facturation',
      content: 'Gérez vos paramètres de facturation mensuelle.',
      query: 'paramètres',
      highlightTarget: 'Paramètres',
    },
    {
      locale: 'vi',
      title: 'Đặt lại mật khẩu tài khoản',
      content: 'Bạn có thể đổi mật khẩu trong phần cài đặt bảo mật.',
      query: 'mật khẩu',
      highlightTarget: 'mật khẩu',
    },
  ]

  try {
    await client.exec('CREATE TABLE docs (locale text PRIMARY KEY, title text, content text, tsv tsvector NOT NULL)')
    for (const c of cases) {
      const tsvQuery = dialect.sqlToQuery(sql`INSERT INTO docs(locale, title, content, tsv) VALUES (${c.locale}, ${c.title}, ${c.content}, ${buildLocalHelpTsv(c.title, null, c.content)})`)
      await client.query(tsvQuery.sql, tsvQuery.params)
    }

    for (const c of cases) {
      const tokens = splitHelpQuery(c.query)
      assert.ok(tokens.length > 0, `expected tokens for ${c.locale} query "${c.query}"`)

      const tsQuery = buildHelpTsQuery(tokens)
      assert.ok(tsQuery, `expected non-null tsquery for ${c.locale}`)

      const compiled = dialect.sqlToQuery(sql`SELECT locale FROM docs WHERE tsv @@ (${tsQuery})`)
      const { rows } = await client.query<{ locale: string }>(compiled.sql, compiled.params)
      assert.ok(rows.some(r => r.locale === c.locale), `expected FTS match for ${c.locale} query "${c.query}"`)

      const ranges = helpHighlightRanges(`${c.title} ${c.content}`, tokens)
      assert.ok(ranges.length > 0, `expected highlight ranges for ${c.locale}`)
      const matchedSlices = ranges.map(([start, end]) => `${c.title} ${c.content}`.slice(start, end).toLowerCase())
      assert.ok(
        matchedSlices.some(s => s.includes(c.highlightTarget.toLowerCase()) || c.highlightTarget.toLowerCase().includes(s)),
        `expected highlight slice matching "${c.highlightTarget}", got ${JSON.stringify(matchedSlices)}`,
      )

      const { excerpt } = buildHelpExcerpt(c.content, null, tokens)
      assert.ok(excerpt.length > 0, `expected non-empty excerpt for ${c.locale}`)
    }
  } finally {
    await client.close()
  }
})

test('draft locale content and unpublished edits never leak into search or vector chunks', async () => {
  const client = new PGlite({ extensions: { vector } })
  const dialect = new PgDialect()
  const db = {
    async execute(query: Parameters<PgDialect['sqlToQuery']>[0]) {
      const { sql: text, params } = dialect.sqlToQuery(query)
      return (await client.query(text, params)).rows
    },
  } as Parameters<typeof queueHelpIndex>[0]
  const pool = {
    query: (text: string, params?: unknown[]) => client.query(text, params),
    connect: async () => ({ query: (text: string, params?: unknown[]) => client.query(text, params), release() {} }),
  } as unknown as Pool

  const prevFlag = process.env.HELP_VECTOR_SEARCH
  const prevKey = process.env.OPENAI_API_KEY
  process.env.HELP_VECTOR_SEARCH = 'true'
  process.env.OPENAI_API_KEY = 'local-test-key'

  try {
    await client.exec(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE organization(id text, metadata text);
      CREATE TABLE help_collection(id text, org_id text, name text, visible bool, ai_enabled bool, locales jsonb NOT NULL DEFAULT '{}'::jsonb);
      CREATE TABLE help_article(
        id uuid PRIMARY KEY, org_id text, collection_id text, short_id text, slug text,
        title text, description text, content text, status text, ai_enabled bool, tsv tsvector
      );
      CREATE TABLE help_article_locale(
        article_id uuid NOT NULL,
        locale varchar(16) NOT NULL,
        title varchar(200) NOT NULL DEFAULT '',
        description varchar(300),
        content text NOT NULL DEFAULT '',
        published_title varchar(200),
        published_description varchar(300),
        published_content text,
        status varchar(20) NOT NULL DEFAULT 'draft',
        tsv tsvector NOT NULL DEFAULT ''::tsvector,
        published_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (article_id, locale)
      );
      CREATE TABLE scheduled_task(
        id uuid PRIMARY KEY, kind text, ref_id uuid, item_id text,
        schedule_at timestamptz, status text, attempts int, result text, manual_retry boolean DEFAULT false, updated_at timestamptz DEFAULT now()
      );
      CREATE UNIQUE INDEX task_reference ON scheduled_task(kind, ref_id) WHERE item_id IS NULL;
      CREATE TABLE content_chunk(
        content_type text NOT NULL DEFAULT 'help_article',
        content_id uuid NOT NULL,
        locale varchar(16) NOT NULL DEFAULT 'en',
        ordinal int NOT NULL,
        org_id text NOT NULL,
        generation_id uuid NOT NULL,
        heading text,
        body text NOT NULL,
        model text NOT NULL,
        index_version text NOT NULL,
        embedding vector(768) NOT NULL,
        PRIMARY KEY (content_type, content_id, locale, ordinal)
      );
      INSERT INTO organization VALUES ('org1', '{"portalModules":{"helpCenter":true}}');
      INSERT INTO help_collection VALUES ('col1', 'org1', 'Security', true, true, '{"ja":{"name":"セキュリティ"}}'::jsonb);
    `)

    const articleId = randomUUID()
    const execSql = async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const compiled = dialect.sqlToQuery(q)
      return client.query(compiled.sql, compiled.params)
    }

    await execSql(sql`
      INSERT INTO help_article(id, org_id, collection_id, short_id, slug, title, description, content, status, ai_enabled, tsv)
      VALUES (${articleId}::uuid, 'org1', 'col1', 'sec101', 'webhook-verification', 'Webhook Verification', NULL, 'Validate HMAC signatures on webhook payloads.', 'published', true, ${buildLocalHelpTsv('Webhook Verification', null, 'Validate HMAC signatures on webhook payloads.')})
    `)
    // Published EN row with an unpublished draft edit ("UnpublishedDraftSecret") that must NOT be in tsv or published_content
    await execSql(sql`
      INSERT INTO help_article_locale(article_id, locale, title, content, published_title, published_content, status, tsv)
      VALUES (${articleId}::uuid, 'en', 'Webhook Verification UnpublishedDraftSecret', 'UnpublishedDraftSecret body', 'Webhook Verification', 'Validate HMAC signatures on webhook payloads.', 'published', ${buildLocalHelpTsv('Webhook Verification', null, 'Validate HMAC signatures on webhook payloads.')})
    `)
    await execSql(sql`
      INSERT INTO help_article_locale(article_id, locale, title, content, published_title, published_content, status, tsv)
      VALUES (${articleId}::uuid, 'ja', 'ウェブフック検証', 'ペイロードの署名を検証します。', 'ウェブフック検証', 'ペイロードの署名を検証します。', 'published', ${buildLocalHelpTsv('ウェブフック検証', null, 'ペイロードの署名を検証します。')})
    `)
    await execSql(sql`
      INSERT INTO help_article_locale(article_id, locale, title, content, published_title, published_content, status, tsv)
      VALUES (${articleId}::uuid, 'zh', '内部机密草稿', '未发布的机密内容不应被搜到。', NULL, NULL, 'draft', ${buildLocalHelpTsv('内部机密草稿', null, '未发布的机密内容不应被搜到。')})
    `)

    await queueHelpIndex(db, articleId)
    const fakeVec = Array.from({ length: 768 }, (_, idx) => (idx === 0 ? 1 : 0))
    const indexed = await indexNextHelpArticle(pool, async inputs => inputs.map(() => fakeVec), undefined, articleId)
    assert.equal(indexed.ready, true)

    // Vector chunks must only contain published locales (en, ja) and published text (never draft secret)
    const { rows: chunks } = await client.query<{ locale: string; body: string }>(
      'SELECT locale, body FROM content_chunk WHERE content_id=$1 ORDER BY locale',
      [articleId],
    )
    assert.deepEqual(chunks.map(c => c.locale), ['en', 'ja'])
    assert.ok(chunks.every(c => !c.body.includes('UnpublishedDraftSecret')))

    // Searching draft-only Chinese text must NOT match when vectors are off
    process.env.HELP_VECTOR_SEARCH = 'false'
    const draftHit = await searchHelpArticles(pool, 'org1', { queries: ['内部机密草稿'] }, 'https://acme.example.com', undefined, undefined, 'zh')
    assert.equal(draftHit.articles.length, 0)

    const secretHit = await searchHelpArticles(pool, 'org1', { queries: ['UnpublishedDraftSecret'] }, 'https://acme.example.com', undefined, undefined, 'en')
    assert.equal(secretHit.articles.length, 0)

    // Searching Japanese Kana hits the published Japanese version and builds /ja/help/... URL
    const jaHit = await searchHelpArticles(pool, 'org1', { queries: ['ウェブフック'] }, 'https://acme.example.com', undefined, undefined, 'ja')
    assert.equal(jaHit.articles.length, 1)
    assert.equal(jaHit.articles[0]?.title, 'ウェブフック検証')
    assert.equal(jaHit.articles[0]?.url, 'https://acme.example.com/ja/help/sec101-webhook-verification')

    // Searching in zh (unpublished) via English keyword falls back to published EN content and non-prefixed URL
    const zhFallbackHit = await searchHelpArticles(pool, 'org1', { queries: ['HMAC'] }, 'https://acme.example.com', undefined, undefined, 'zh')
    assert.equal(zhFallbackHit.articles.length, 1)
    assert.equal(zhFallbackHit.articles[0]?.title, 'Webhook Verification')
    assert.equal(zhFallbackHit.articles[0]?.url, 'https://acme.example.com/help/sec101-webhook-verification')
  } finally {
    process.env.HELP_VECTOR_SEARCH = prevFlag
    process.env.OPENAI_API_KEY = prevKey
    await client.close()
  }
})

test('Agent multilingual search deduplicates multi-locale hits and degrades gracefully when vector embedding fails', async () => {
  const client = new PGlite({ extensions: { vector } })
  const dialect = new PgDialect()
  const pool = {
    query: (text: string, params?: unknown[]) => client.query(text, params),
  } as unknown as Pool

  const prevFlag = process.env.HELP_VECTOR_SEARCH
  const prevKey = process.env.OPENAI_API_KEY
  process.env.HELP_VECTOR_SEARCH = 'true'
  process.env.OPENAI_API_KEY = 'local-test-key'

  try {
    await client.exec(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE organization(id text, metadata text);
      CREATE TABLE help_collection(id text, org_id text, name text, visible bool, ai_enabled bool, locales jsonb NOT NULL DEFAULT '{}'::jsonb);
      CREATE TABLE help_article(
        id uuid PRIMARY KEY, org_id text, collection_id text, short_id text, slug text,
        title text, description text, content text, status text, ai_enabled bool, tsv tsvector
      );
      CREATE TABLE help_article_locale(
        article_id uuid NOT NULL,
        locale varchar(16) NOT NULL,
        title varchar(200) NOT NULL DEFAULT '',
        description varchar(300),
        content text NOT NULL DEFAULT '',
        published_title varchar(200),
        published_description varchar(300),
        published_content text,
        status varchar(20) NOT NULL DEFAULT 'draft',
        tsv tsvector NOT NULL DEFAULT ''::tsvector,
        PRIMARY KEY (article_id, locale)
      );
      CREATE TABLE scheduled_task(
        id uuid PRIMARY KEY, kind text, ref_id uuid, status text, result text
      );
      CREATE TABLE content_chunk(
        content_type text NOT NULL, content_id uuid NOT NULL, locale varchar(16) NOT NULL,
        ordinal int NOT NULL, org_id text NOT NULL, generation_id uuid NOT NULL,
        body text NOT NULL, model text NOT NULL, index_version text NOT NULL,
        embedding vector(768) NOT NULL,
        PRIMARY KEY (content_type, content_id, locale, ordinal)
      );
      INSERT INTO organization VALUES ('org1', '{"portalModules":{"helpCenter":true}}');
      INSERT INTO help_collection VALUES ('col1', 'org1', 'Account', true, true, '{"ko":{"name":"계정"},"ru":{"name":"Аккаунт"}}'::jsonb);
    `)

    const articleId = randomUUID()
    const taskId = randomUUID()
    const execSql = async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const compiled = dialect.sqlToQuery(q)
      return client.query(compiled.sql, compiled.params)
    }

    await execSql(sql`
      INSERT INTO help_article(id, org_id, collection_id, short_id, slug, title, description, content, status, ai_enabled, tsv)
      VALUES (${articleId}::uuid, 'org1', 'col1', 'acc900', 'reset-password', 'Reset Password', NULL, 'Use forgot password to recover access.', 'published', true, ${buildLocalHelpTsv('Reset Password', null, 'Use forgot password to recover access.')})
    `)
    for (const [loc, title, body] of [
      ['en', 'Reset Password', 'Use forgot password to recover access.'],
      ['ko', '비밀번호 재설정', '비밀번호 찾기를 사용하여 계정을 복구하세요.'],
      ['ru', 'Сброс пароля', 'Используйте восстановление пароля для входа.'],
    ] as const) {
      await execSql(sql`
        INSERT INTO help_article_locale(article_id, locale, title, content, published_title, published_content, status, tsv)
        VALUES (${articleId}::uuid, ${loc}, ${title}, ${body}, ${title}, ${body}, 'published', ${buildLocalHelpTsv(title, null, body)})
      `)
    }

    const vec = JSON.stringify(Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)))
    await client.query("INSERT INTO scheduled_task VALUES ($1, 'help_index', $2, 'done', 'indexed')", [taskId, articleId])
    await client.query(
      `INSERT INTO content_chunk VALUES
         ('help_article', $1, 'en', 0, 'org1', $2, 'Use forgot password to recover access.', $4, $5, $3::vector(768)),
         ('help_article', $1, 'ko', 0, 'org1', $2, '비밀번호 찾기를 사용하여 계정을 복구하세요.', $4, $5, $3::vector(768)),
         ('help_article', $1, 'ru', 0, 'org1', $2, 'Используйте восстановление пароля для входа.', $4, $5, $3::vector(768))`,
      [articleId, taskId, vec, HELP_EMBEDDING_MODEL, HELP_INDEX_VERSION],
    )

    // Vector search returns 1 deduplicated hit preferring requested locale
    const ruVecHits = await searchHelpVectors(pool, 'org1', 'пароль', 'public', 5, async () => [Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))], 'ru')
    assert.equal(ruVecHits.length, 1)
    assert.equal(ruVecHits[0]?.locale, 'ru')
    assert.equal(ruVecHits[0]?.title, 'Сброс пароля')
    assert.equal(ruVecHits[0]?.collectionName, 'Аккаунт')

    // Embedding provider fails -> Agent search degrades gracefully to Korean FTS + semantic warning
    const failingEmbed = async () => {
      throw new Error('upstream embedding timeout')
    }
    const koResult = await searchHelpArticles(
      pool,
      'org1',
      { queries: ['비밀번호', 'password'] },
      'https://acme.example.com',
      failingEmbed,
      undefined,
      'ko',
    )
    assert.equal(koResult.articles.length, 1, 'same article matched by ko + en queries must be deduplicated')
    assert.equal(koResult.articles[0]?.title, '비밀번호 재설정')
    assert.equal(koResult.articles[0]?.url, 'https://acme.example.com/ko/help/acc900-reset-password')
    assert.deepEqual(koResult.articles[0]?.matched_queries, ['비밀번호', 'password'])
    assert.ok(koResult.warnings.some(w => w.stage === 'semantic'))
    assert.equal(koResult.failedQueries.length, 0)
  } finally {
    process.env.HELP_VECTOR_SEARCH = prevFlag
    process.env.OPENAI_API_KEY = prevKey
    await client.close()
  }
})

test('translateFields rejects corrupted placeholders or missing fields and translateWithCache recovers on retry and expired lease', async () => {
  // 1. Mock OpenAI-compatible HTTP server to test real translateFields validation
  let mode: 'corrupt_token' | 'missing_field' | 'ok' = 'corrupt_token'
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: string }>
      }
      const userMsg = JSON.parse(body.messages.find(m => m.role === 'user')!.content) as {
        fields: Record<string, string>
      }
      let payload: Record<string, unknown>
      if (mode === 'corrupt_token') {
        payload = {
          detectedSourceLocale: 'en',
          fields: { text: '打开链接但丢掉了占位符' },
        }
      } else if (mode === 'missing_field') {
        payload = {
          detectedSourceLocale: 'en',
          fields: {},
        }
      } else {
        payload = {
          detectedSourceLocale: 'en',
          fields: { text: `已翻译：${userMsg.fields.text}` },
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-edge',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
      }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')

  const prevApiKey = process.env.TRANSLATION_API_KEY
  const prevBaseUrl = process.env.TRANSLATION_BASE_URL
  const prevOpenAiKey = process.env.OPENAI_API_KEY
  process.env.TRANSLATION_API_KEY = 'test-key'
  process.env.TRANSLATION_BASE_URL = `http://127.0.0.1:${address.port}/v1`

  const pglite = new PGlite()
  const db = drizzle(pglite)

  try {
    await pglite.exec(`
      CREATE TABLE content_translation (
        entity_type varchar(24) NOT NULL,
        entity_id text NOT NULL,
        locale varchar(16) NOT NULL,
        org_id text NOT NULL,
        source_locale varchar(16),
        source_hash varchar(64) NOT NULL,
        status varchar(16) NOT NULL DEFAULT 'pending',
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (entity_type, entity_id, locale)
      );
    `)

    const textWithCode = 'Run `pnpm build` and visit https://docs.example.com/guide'

    // Corrupted placeholder must throw TranslationError('invalid_response') instead of returning untranslated original
    mode = 'corrupt_token'
    await assert.rejects(
      () => translateFields({ fields: { text: textWithCode }, targetLocale: 'zh-TW' }),
      (err: unknown) => err instanceof TranslationError && err.code === 'invalid_response' && err.retryable,
    )

    // Missing field must also throw TranslationError('invalid_response')
    mode = 'missing_field'
    await assert.rejects(
      () => translateFields({ fields: { text: textWithCode }, targetLocale: 'zh-TW' }),
      (err: unknown) => err instanceof TranslationError && err.code === 'invalid_response',
    )

    // translateWithCache must record status='failed' (NOT 'ready') so cache is never poisoned
    const itemId = 'msg-edge-1'
    const hash = computeTranslationHash({ text: textWithCode })
    mode = 'corrupt_token'
    const first = await translateWithCache({
      db,
      orgId: 'org1',
      entityType: 'conversation_item',
      targetLocale: 'zh-TW',
      items: [{ id: itemId, sourceHash: hash, fields: { text: textWithCode } }],
    })
    assert.equal(first.get(itemId)?.status, 'failed')
    const failedRow = await pglite.query<{ status: string }>(
      "SELECT status FROM content_translation WHERE entity_id=$1 AND locale='zh-TW'",
      [itemId],
    )
    assert.equal(failedRow.rows[0]?.status, 'failed')

    // Subsequent call with healthy model retries failed row and transitions to 'ready'
    mode = 'ok'
    const recovered = await translateWithCache({
      db,
      orgId: 'org1',
      entityType: 'conversation_item',
      targetLocale: 'zh-TW',
      items: [{ id: itemId, sourceHash: hash, fields: { text: textWithCode } }],
    })
    assert.equal(recovered.get(itemId)?.status, 'ready')
    assert.equal(recovered.get(itemId)?.sourceLocale, 'en')
    assert.ok((recovered.get(itemId)?.payload.text as string).includes('`pnpm build`'))
    assert.ok((recovered.get(itemId)?.payload.text as string).includes('https://docs.example.com/guide'))

    // Stale 'pending' lease older than 30 seconds is reclaimed and completed
    const staleId = 'msg-stale-lease'
    const staleHash = computeTranslationHash({ text: 'Hello world' })
    await pglite.query(
      `INSERT INTO content_translation(entity_type, entity_id, locale, org_id, source_hash, status, payload, updated_at)
       VALUES ('conversation_item', $1, 'ja', 'org1', $2, 'pending', '{}'::jsonb, now() - interval '60 seconds')`,
      [staleId, staleHash],
    )
    const reclaimed = await translateWithCache({
      db,
      orgId: 'org1',
      entityType: 'conversation_item',
      targetLocale: 'ja',
      items: [{ id: staleId, sourceHash: staleHash, fields: { text: 'Hello world' } }],
    })
    assert.equal(reclaimed.get(staleId)?.status, 'ready')

    // Unconfigured API key marks row failed cleanly without throwing
    delete process.env.TRANSLATION_API_KEY
    delete process.env.OPENAI_API_KEY
    const unconfId = 'msg-unconfigured'
    const unconfRes = await translateWithCache({
      db,
      orgId: 'org1',
      entityType: 'conversation_item',
      targetLocale: 'fr',
      items: [{ id: unconfId, sourceHash: computeTranslationHash({ text: 'Hi' }), fields: { text: 'Hi' } }],
    })
    assert.equal(unconfRes.get(unconfId)?.status, 'failed')
  } finally {
    if (prevApiKey === undefined) delete process.env.TRANSLATION_API_KEY
    else process.env.TRANSLATION_API_KEY = prevApiKey
    if (prevBaseUrl === undefined) delete process.env.TRANSLATION_BASE_URL
    else process.env.TRANSLATION_BASE_URL = prevBaseUrl
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAiKey
    await pglite.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('portal routes allow all 12 UI locales while respecting cookie, Accept-Language weights, and widget locale fallback', () => {
  // 1. Portal UI enables all 12 locales regardless of org supportedLocales
  const enZhConfig = resolveMultilingual({
    multilingual: { defaultLocale: 'en', supportedLocales: ['en', 'zh'] },
  })
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/ja/help/abc123-guide', config: enZhConfig }),
    null,
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/fr/p/dark-mode', config: enZhConfig }),
    null,
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/de/changelog', config: enZhConfig }),
    null,
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/zh/help/abc123-guide', config: enZhConfig }),
    null,
  )
  // Root / picks cookie first, then Accept-Language respecting q weights & q=0 exclusion
  assert.equal(
    resolvePortalLocaleRedirect({
      pathname: '/',
      config: enZhConfig,
      cookieLocale: 'ja',
      acceptLanguage: 'fr-FR;q=0.9, zh-CN;q=0.8, en;q=0.5',
    }),
    '/ja',
  )
  assert.equal(
    resolvePortalLocaleRedirect({
      pathname: '/',
      config: enZhConfig,
      acceptLanguage: 'fr-FR;q=0.9, zh-CN;q=0.8, en;q=0.5',
    }),
    '/fr',
  )
  assert.deepEqual(
    parseAcceptLanguage('ja;q=0, zh-Hant-HK;q=0.7, fr;q=0.9, en-US;q=0.5'),
    ['fr', 'zh-TW', 'en'],
  )

  // 2. Non-English defaultLocale (JA default) redirects bare / to /ja when no cookie/Accept-Language
  const jaOnlyConfig = resolveMultilingual({
    multilingual: { defaultLocale: 'ja', supportedLocales: ['ja', 'zh'] },
  })
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/', config: jaOnlyConfig }),
    '/ja',
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/help/abc123-guide', config: jaOnlyConfig }),
    null,
  )
  // Non-portal routes are never redirected by portal locale rules
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/dashboard/inbox', config: jaOnlyConfig }),
    null,
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/api/posts', config: jaOnlyConfig }),
    null,
  )
  assert.equal(
    resolvePortalLocaleRedirect({ pathname: '/widget/embed', config: jaOnlyConfig }),
    null,
  )

  // 3. Widget locale falls back to workspace defaultLocale when requested locale was disabled
  assert.equal(resolveWidgetLocale('fr', ['fr-FR'], jaOnlyConfig), 'ja')
  assert.equal(resolveWidgetLocale('auto', ['de-DE', 'zh-CN'], jaOnlyConfig), 'zh')
})
