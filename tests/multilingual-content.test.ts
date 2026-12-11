import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite/vector'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { searchHelpVectors } from '../server/lib/help-search/vector-search'
import { searchHelpArticles } from '../server/lib/agent/help-search'
import { listHelpCatalog } from '../server/lib/agent/help-catalog'
import { ensureHelpIndex, pauseHelpIndex, queueHelpIndex } from '../server/lib/help-search/jobs'
import { indexNextHelpArticle } from '../server/lib/help-search/indexer'
import { helpIndexStatus } from '../server/lib/help-search/management'
import { computeTranslationHash } from '../server/lib/translation'
import { resolveLocaleMismatch } from '../shared/utils/locale-guard'
import { resolveLocalizedWelcome, resolveMultilingual } from '../shared/utils/multilingual'

test('listHelpCatalog returns 1 localized row per article without duplicates', async () => {
  const db = new PGlite()
  const pool = { query: async (text: string, args?: unknown[]) => db.query(text, args) } as unknown as Pool
  try {
    await db.exec(`
      CREATE TABLE help_collection(
        id text, org_id text, name text, locales jsonb NOT NULL DEFAULT '{}'::jsonb, position int, ai_enabled bool
      );
      CREATE TABLE help_article(
        id text, org_id text, collection_id text, title text, description text, position int, ai_enabled bool
      );
      CREATE TABLE help_article_locale(
        article_id text, locale varchar(16), status text, published_title text, published_description text
      );
      INSERT INTO help_collection VALUES (
        'c1', 'org1', 'Billing', '{"zh":{"name":"账单与支付"}}'::jsonb, 0, true
      );
      INSERT INTO help_article VALUES
        ('a1', 'org1', 'c1', 'Refund policy', 'How refunds work', 0, true),
        ('a2', 'org1', 'c1', 'Invoices', 'Download PDF invoices', 1, true);
      INSERT INTO help_article_locale VALUES
        ('a1', 'en', 'published', 'Refund policy', 'How refunds work'),
        ('a1', 'zh', 'published', '退款政策', '了解退款流程与时效'),
        ('a2', 'en', 'published', 'Invoices', 'Download PDF invoices'),
        ('a2', 'zh', 'draft', '发票（草稿）', '不应该展示给客户');
    `)

    const zhCatalog = await listHelpCatalog(pool, 'org1', { preferredLocale: 'zh', defaultLocale: 'en' })
    assert.equal(zhCatalog.total, 2)
    assert.equal(zhCatalog.articles.length, 2)
    assert.deepEqual(zhCatalog.articles[0], {
      id: 'a1',
      title: '退款政策',
      description: '了解退款流程与时效',
      collectionId: 'c1',
      collectionName: '账单与支付',
    })
    assert.deepEqual(zhCatalog.articles[1], {
      id: 'a2',
      title: 'Invoices',
      description: 'Download PDF invoices',
      collectionId: 'c1',
      collectionName: '账单与支付',
    })
  } finally {
    await db.close()
  }
})

test('single article-level scheduled_task indexes all published locales into content_chunk cleanly', async () => {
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
      CREATE TABLE help_article(id uuid PRIMARY KEY, org_id text, title text, description text, content text, status text);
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
    `)

    const id = randomUUID()
    await client.query(
      "INSERT INTO help_article(id, org_id, title, description, content, status) VALUES ($1, 'org1', 'Guide', NULL, 'English body', 'published')",
      [id],
    )
    await client.query(
      `INSERT INTO help_article_locale(article_id, locale, title, content, published_title, published_content, status)
       VALUES
         ($1, 'en', 'Guide', 'English body', 'Guide', 'English body', 'published'),
         ($1, 'zh', '指南', '中文正文内容', '指南', '中文正文内容', 'published'),
         ($1, 'ja', 'ガイド下書き', '下書き本文', NULL, NULL, 'draft')`,
      [id],
    )

    await queueHelpIndex(db, id)
    const tasksBefore = await client.query('SELECT id, status FROM scheduled_task WHERE ref_id=$1', [id])
    assert.equal(tasksBefore.rows.length, 1, 'exactly 1 scheduled_task per article')

    const rows = await db.execute(sql`SELECT ${helpIndexStatus()} AS status FROM help_article WHERE id=${id}`)
    assert.equal(rows[0]?.status, 'indexing')

    const fakeVec = Array.from({ length: 768 }, (_, idx) => (idx === 0 ? 1 : 0))
    const run = await indexNextHelpArticle(pool, async (inputs) => inputs.map(() => fakeVec), undefined, id)
    assert.equal(run.ready, true)

    const readyRows = await db.execute(sql`SELECT ${helpIndexStatus()} AS status FROM help_article WHERE id=${id}`)
    assert.equal(readyRows[0]?.status, 'ready')
    assert.equal(await ensureHelpIndex(db, id), false)

    const chunkLocales = await client.query<{ locale: string }>(
      "SELECT DISTINCT locale FROM content_chunk WHERE content_id=$1 ORDER BY locale",
      [id],
    )
    assert.deepEqual(chunkLocales.rows.map(r => r.locale), ['en', 'zh'])

    await client.exec(`
      CREATE TABLE organization(id text, metadata text);
      CREATE TABLE help_collection(id text, org_id text, name text, visible bool, ai_enabled bool, locales jsonb);
      INSERT INTO organization VALUES ('org1', '{}');
      INSERT INTO help_collection VALUES ('docs','org1','Help',true,true,'{}');
      ALTER TABLE help_article ADD COLUMN collection_id text DEFAULT 'docs',
        ADD COLUMN slug text DEFAULT 'guide', ADD COLUMN short_id text DEFAULT 'abc',
        ADD COLUMN ai_enabled bool DEFAULT true, ADD COLUMN tsv tsvector;
    `)
    for (const audience of ['public', 'agent'] as const) {
      const hits = await searchHelpVectors(pool, 'org1', 'guide', audience, 3, async () => [fakeVec], 'zh')
      assert.equal(hits[0]?.locale, 'zh')
      assert.equal(hits[0]?.title, '指南')
    }
    process.env.HELP_VECTOR_SEARCH = 'false'
    await client.exec(`
      INSERT INTO help_article(id, org_id, title, content, status, tsv)
      SELECT ('00000000-0000-4000-8000-00000000000' || n)::uuid,
        'org1', 'Guide ' || n, 'invoice', 'published',
        setweight(to_tsvector('english','invoice'), CASE WHEN n=4 THEN 'A' ELSE 'D' END::"char")
      FROM generate_series(1,4) n;
    `)
    const ranked = await searchHelpArticles(pool, 'org1', { queries: ['invoice'] }, 'http://localhost', undefined, undefined, 'zh')
    assert.equal(ranked.articles[0]?.title, 'Guide 4')

    await pauseHelpIndex(db, id)
  } finally {
    process.env.HELP_VECTOR_SEARCH = prevFlag
    process.env.OPENAI_API_KEY = prevKey
    await client.close()
  }
})

test('dual snapshot state transitions, portal welcome fallback, and locale mismatch guard', () => {
  const sourceV1 = computeTranslationHash({ title: 'Hello', content: 'World' })
  const sourceV2 = computeTranslationHash({ title: 'Hello v2', content: 'World updated' })
  assert.notEqual(sourceV1, sourceV2)

  const multilingual = resolveMultilingual({
    multilingual: {
      defaultLocale: 'en',
      supportedLocales: ['en', 'zh', 'ja'],
      portalI18n: {
        zh: { welcomeTitle: '欢迎提交反馈' },
      },
    },
  })
  const welcomeZh = resolveLocalizedWelcome({ welcomeTitle: 'Feedback', welcomeDescription: 'Share ideas', primaryColor: '#111111' }, multilingual, 'zh')
  assert.equal(welcomeZh.welcomeTitle, '欢迎提交反馈')
  assert.equal(welcomeZh.welcomeDescription, 'Share ideas')

  assert.equal(resolveLocaleMismatch('en', 'zh'), 'zh')
  assert.equal(resolveLocaleMismatch('zh-TW', 'zh'), null)
})

test('help_article_locale and changelog_locale upserts avoid PG 42P08 parameter type ambiguity', async () => {
  const client = new PGlite()
  try {
    await client.exec(`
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
      CREATE TABLE changelog_locale(
        changelog_id uuid NOT NULL,
        locale varchar(16) NOT NULL,
        title varchar(70) NOT NULL DEFAULT '',
        content text NOT NULL DEFAULT '',
        published_title varchar(70),
        published_content text,
        status varchar(20) NOT NULL DEFAULT 'draft',
        published_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (changelog_id, locale)
      );
    `)

    const articleId = randomUUID()
    await client.query(`INSERT INTO help_article_locale(
        article_id,locale,title,description,content,published_title,published_description,published_content,
        status,tsv,published_at,updated_at
      ) VALUES($1,$2,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,
        CASE WHEN $9::boolean THEN 'published' ELSE 'draft' END,
        setweight(to_tsvector('english',coalesce($3::text,'')),'A')
        || setweight(to_tsvector('english',coalesce($4::text,'')),'B')
        || setweight(to_tsvector('english',coalesce($10::text,'')),'C'),
        CASE WHEN $9::boolean THEN clock_timestamp() ELSE NULL END,
        clock_timestamp()
      )
      ON CONFLICT(article_id,locale) DO UPDATE SET
        title=excluded.title,description=excluded.description,content=excluded.content,
        published_title=CASE WHEN $9::boolean THEN excluded.published_title ELSE help_article_locale.published_title END,
        published_description=CASE WHEN $9::boolean THEN excluded.published_description ELSE help_article_locale.published_description END,
        published_content=CASE WHEN $9::boolean THEN excluded.published_content ELSE help_article_locale.published_content END,
        status=CASE WHEN $9::boolean THEN 'published' ELSE help_article_locale.status END,
        tsv=CASE WHEN $9::boolean OR help_article_locale.status <> 'published' THEN excluded.tsv ELSE help_article_locale.tsv END,
        published_at=CASE WHEN $9::boolean THEN coalesce(help_article_locale.published_at, clock_timestamp()) ELSE help_article_locale.published_at END,
        updated_at=clock_timestamp()`,
      [articleId, 'zh', '测试文章', null, '测试自动翻译', '测试文章', null, '测试自动翻译', true, '测试自动翻译'],
    )

    const { rows: [helpRow] } = await client.query<{ status: string, published_title: string | null }>(
      'SELECT status, published_title FROM help_article_locale WHERE article_id=$1 AND locale=$2',
      [articleId, 'zh'],
    )
    assert.deepEqual(helpRow, { status: 'published', published_title: '测试文章' })

    const changelogId = randomUUID()
    await client.query(`INSERT INTO changelog_locale(
        changelog_id,locale,title,content,published_title,published_content,
        status,published_at,updated_at
      ) VALUES($1,$2,$3::text,$4::text,$5::text,$6::text,
        CASE WHEN $7::boolean THEN 'published' ELSE 'draft' END,
        CASE WHEN $7::boolean THEN clock_timestamp() ELSE NULL END,
        clock_timestamp()
      )`,
      [changelogId, 'ja', 'アップデート', '自動翻訳テスト', 'アップデート', '自動翻訳テスト', true],
    )
    const { rows: [chgRow] } = await client.query<{ status: string, published_title: string | null }>(
      'SELECT status, published_title FROM changelog_locale WHERE changelog_id=$1 AND locale=$2',
      [changelogId, 'ja'],
    )
    assert.deepEqual(chgRow, { status: 'published', published_title: 'アップデート' })
  } finally {
    await client.close()
  }
})
