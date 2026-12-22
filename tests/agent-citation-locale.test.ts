import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import type { Pool } from 'pg'
import { inferCustomerMessageLocale, resolveAgentPreferredLocale } from '../shared/utils/message-locale'
import { contentSchema } from '../shared/agent/content'
import { loadAgentPromptContext } from '../server/lib/agent/prompts/context'
import { loadCitationCandidates, removeUnverifiedAnswerLinks } from '../server/lib/agent/citation-evidence'
import type { Actor } from '../server/lib/agent/runtime'

test('inferCustomerMessageLocale and resolveAgentPreferredLocale prioritize customer message language over Widget UI locale', () => {
  const supported = ['ja', 'en', 'zh'] as const

  // Customer screenshot scenario: JP Widget UI, customer asks in Simplified Chinese
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['生图的积分消耗是多少'],
      uiLocale: 'ja',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'zh',
  )

  // JP Widget UI, customer asks in English
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['How many credits does image generation cost?'],
      uiLocale: 'ja',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'en',
  )

  // ZH Widget UI, customer asks in Japanese
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['画像生成のクレジット消費はいくらですか？'],
      uiLocale: 'zh',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'ja',
  )

  // Traditional Chinese maps to zh when only zh is enabled
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['生圖的積分消耗是多少'],
      uiLocale: 'ja',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'zh',
  )

  // Traditional Chinese resolves to zh-TW when both zh and zh-TW are enabled
  assert.equal(
    inferCustomerMessageLocale('請問生圖的積分消耗是多少？', { supportedLocales: ['zh', 'zh-TW', 'en'], uiLocale: 'ja' }),
    'zh-TW',
  )

  // Multi-turn: short ambiguous follow-up inherits prior customer message language
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['4K?', '生图的积分消耗是多少'],
      uiLocale: 'ja',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'zh',
  )

  // Non-prose / numeric / image-only message falls back to Widget UI locale
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['12345'],
      uiLocale: 'en',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'en',
  )

  // Unsupported message language (Korean) falls back to Widget UI locale (en), then defaultLocale (ja)
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['이미지 생성 크레딧이 얼마인가요?'],
      uiLocale: 'en',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'en',
  )
  assert.equal(
    resolveAgentPreferredLocale({
      messageTexts: ['이미지 생성 크레딧이 얼마인가요?'],
      uiLocale: 'fr',
      defaultLocale: 'ja',
      supportedLocales: supported,
    }),
    'ja',
  )
})

test('loadAgentPromptContext, loadCitationCandidates, contentSchema, and localized link cleanup honor customer message locale', async () => {
  const db = new PGlite()
  const pool = {
    query: (text: string, params?: unknown[]) => db.query(text, params),
  } as unknown as Pool

  const orgId = randomUUID()
  const collectionId = randomUUID()
  const articleId = randomUUID()
  const customerId = randomUUID()

  try {
    await db.exec(`
      CREATE TABLE organization (id text PRIMARY KEY, name text NOT NULL, metadata text);
      CREATE TABLE organization_widget (org_id text PRIMARY KEY, enabled boolean DEFAULT true, support_email text, disabled_builtins jsonb, custom_rules jsonb, conversation_retention_days int DEFAULT 90);
      CREATE TABLE organization_setting (org_id text, key text, value jsonb, PRIMARY KEY (org_id, key));
      CREATE TABLE board (id text PRIMARY KEY, org_id text, name text, description text, position int DEFAULT 0);
      CREATE TABLE help_collection (id uuid PRIMARY KEY, org_id text NOT NULL, name text NOT NULL, locales jsonb NOT NULL DEFAULT '{}'::jsonb, visible boolean DEFAULT true, ai_enabled boolean DEFAULT true, position int DEFAULT 0);
      CREATE TABLE help_article (id uuid PRIMARY KEY, org_id text NOT NULL, collection_id uuid NOT NULL, short_id text NOT NULL, slug text NOT NULL, title text NOT NULL, description text, content text NOT NULL, status text NOT NULL DEFAULT 'published', ai_enabled boolean DEFAULT true, position int DEFAULT 0);
      CREATE TABLE help_article_locale (article_id uuid NOT NULL, locale varchar(16) NOT NULL, published_title text, published_description text, published_content text, status text NOT NULL DEFAULT 'draft', PRIMARY KEY (article_id, locale));
      CREATE TABLE ai_training_website (id uuid PRIMARY KEY, org_id text NOT NULL, url text NOT NULL, ai_enabled boolean DEFAULT true, created_at timestamptz DEFAULT now());
      CREATE TABLE ai_training_web_page (id uuid PRIMARY KEY, org_id text NOT NULL, website_id uuid NOT NULL, url text NOT NULL, metadata jsonb, indexed_at timestamptz);
    `)

    const orgMeta = JSON.stringify({
      multilingual: {
        defaultLocale: 'ja',
        supportedLocales: ['ja', 'en', 'zh'],
      },
      portalModules: { helpCenter: true },
    })
    await db.query('INSERT INTO organization VALUES ($1, $2, $3)', [orgId, 'Gazouya', orgMeta])
    await db.query('INSERT INTO organization_widget(org_id, enabled) VALUES ($1, true)', [orgId])
    await db.query(
      'INSERT INTO help_collection(id, org_id, name, locales, visible, ai_enabled) VALUES ($1, $2, $3, $4::jsonb, true, true)',
      [collectionId, orgId, 'ガイド', JSON.stringify({ ja: { name: 'ガイド' }, zh: { name: '使用指南' }, en: { name: 'Guides' } })],
    )
    await db.query(
      `INSERT INTO help_article(id, org_id, collection_id, short_id, slug, title, description, content, status, ai_enabled)
       VALUES ($1, $2, $3, 'abc123', 'image-generation', '画像生成と編集', '画像生成の説明', '画像生成には1K 2クレジットが必要です。', 'published', true)`,
      [articleId, orgId, collectionId],
    )
    await db.query(
      `INSERT INTO help_article_locale(article_id, locale, published_title, published_description, published_content, status) VALUES
       ($1, 'ja', '画像生成と編集', '画像生成の説明', '画像生成には1K 2クレジットが必要です。', 'published'),
       ($1, 'zh', '图像生成与编辑', '图像生成说明', '生图积分消耗：1K 2积分，2K 7积分，4K 9积分。', 'published'),
       ($1, 'en', 'Image Generation and Editing', 'Image generation guide', 'Image generation costs 2 credits for 1K.', 'published')`,
      [articleId],
    )

    const actor = {
      orgId,
      customerId,
      session: { user: { id: customerId, isAnonymous: true }, session: {} },
      requestOrigin: 'https://gazouya.feedlog.app',
      customerLocale: 'ja',
      retentionDays: 90,
    } as unknown as Actor

    // Case 1: JP Widget UI + Chinese customer message -> preferredLocale = 'zh', Chinese catalog & citation candidate
    const zhCtx = await loadAgentPromptContext(pool, actor, 'ja', ['生图的积分消耗是多少'])
    assert.equal(zhCtx.preferredLocale, 'zh')
    assert.equal(zhCtx.articles[0]?.title, '图像生成与编辑')
    assert.equal(zhCtx.articles[0]?.collectionName, '使用指南')

    const zhCandidates = await loadCitationCandidates(pool, orgId, [articleId], 'https://gazouya.feedlog.app', zhCtx.preferredLocale)
    assert.equal(zhCandidates[0]?.title, '图像生成与编辑')
    assert.equal(zhCandidates[0]?.content, '生图积分消耗：1K 2积分，2K 7积分，4K 9积分。')
    assert.equal(zhCandidates[0]?.url, 'https://gazouya.feedlog.app/zh/help/abc123-image-generation')

    // Case 2: JP Widget UI + English customer message -> preferredLocale = 'en', English catalog & citation candidate
    const enCtx = await loadAgentPromptContext(pool, actor, 'ja', ['How many credits does image generation cost?'])
    assert.equal(enCtx.preferredLocale, 'en')
    assert.equal(enCtx.articles[0]?.title, 'Image Generation and Editing')

    const enCandidates = await loadCitationCandidates(pool, orgId, [articleId], 'https://gazouya.feedlog.app', enCtx.preferredLocale)
    assert.equal(enCandidates[0]?.title, 'Image Generation and Editing')
    assert.equal(enCandidates[0]?.url, 'https://gazouya.feedlog.app/help/abc123-image-generation')

    // Case 3: Multi-turn follow-up ("4K?") inherits prior Chinese customer turn even under JP UI
    const followUpCtx = await loadAgentPromptContext(pool, actor, 'ja', ['4K?', '生图的积分消耗是多少'])
    assert.equal(followUpCtx.preferredLocale, 'zh')

    // Case 4: Unpublished Chinese locale falls back to default Japanese cleanly
    await db.query("UPDATE help_article_locale SET status = 'draft' WHERE article_id = $1 AND locale = 'zh'", [articleId])
    const fallbackCandidates = await loadCitationCandidates(pool, orgId, [articleId], 'https://gazouya.feedlog.app', 'zh')
    assert.equal(fallbackCandidates[0]?.title, '画像生成と編集')
    assert.equal(fallbackCandidates[0]?.url, 'https://gazouya.feedlog.app/help/abc123-image-generation')

    // Case 5: contentSchema accepts optional locale on article_reference (backwards-compatible)
    assert.equal(
      contentSchema.safeParse({
        parts: [{ type: 'article_reference', articles: [{ article_id: articleId, slug: 'abc123-image-generation', title: '图像生成与编辑', locale: 'zh' }] }],
      }).success,
      true,
    )
    assert.equal(
      contentSchema.safeParse({
        parts: [{ type: 'article_reference', articles: [{ article_id: articleId, slug: 'abc123-image-generation', title: '画像生成と編集' }] }],
      }).success,
      true,
    )

    // Case 6: Localized help links are preserved and origin-repaired by removeUnverifiedAnswerLinks
    const answerWithLocalizedLink = '详情请查看 [图像生成与编辑](https://other.example/zh/help/abc123-image-generation)。'
    const cleaned = removeUnverifiedAnswerLinks(
      answerWithLocalizedLink,
      zhCandidates,
      new Set([articleId]),
      ['https://gazouya.feedlog.app/zh/help/abc123-image-generation'],
    )
    assert.equal(cleaned, '详情请查看 [图像生成与编辑](https://gazouya.feedlog.app/zh/help/abc123-image-generation)。')
  } finally {
    await db.close()
  }
})
