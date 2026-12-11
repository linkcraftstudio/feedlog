import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { buildToolbarLabels } from '../shared/lib/markdown-editor-labels'
import { editorLanguage } from '../shared/utils/editor-language'
import {
  canOfferFeedbackTranslation,
  hasDistinctFeedbackTranslation,
  looksLikeLocale,
  resolveFeedbackBadgeState,
  shouldDisplayFeedbackTranslation,
} from '../shared/utils/feedback-translation-badge'
import {
  deriveConversationCustomerLocale,
  resolveMessageLanguageState,
  showsWorkingTranslation,
  type InboxTranslatableItem,
} from '../shared/utils/inbox-message-translation'
import { listConversations, readInbox } from '../server/lib/inbox/queries'
import type { InboxRuntime } from '../server/lib/inbox/service'
import { listInput, pageInput } from '../shared/inbox/schemas'
import { SUPPORTED_LOCALE_CODES } from '../shared/constants/locales'
import translations from '../server/lib/onboarding/collection-locales.json'

test('editor restores explicit content language, then personal preference, then workspace default', () => {
  assert.equal(editorLanguage('ja', 'zh', 'en', ['zh', 'en'], [{ locale: 'ja', title: '記事', content: '' }]), 'ja')
  assert.equal(editorLanguage(undefined, 'zh-CN', 'en', ['en', 'zh'], [{ locale: 'en', title: 'Article', content: '' }, { locale: 'zh', title: '文章', content: '' }]), 'zh')
  assert.equal(editorLanguage(undefined, 'zh', 'en', ['zh', 'en'], [{ locale: 'ja', title: '記事', content: '' }]), 'ja')
  assert.equal(editorLanguage('de', null, 'zh', ['en', 'zh'], []), 'zh')
})

test('new and existing sample collections share translations and preserve workspace edits', async () => {
  const db = new PGlite()
  try {
    await db.exec("CREATE TABLE help_collection (name text, description text, icon text, locales jsonb NOT NULL DEFAULT '{}')")
    for (const [key, locales] of Object.entries(translations)) {
      assert.deepEqual(Object.keys(locales).sort(), [...SUPPORTED_LOCALE_CODES].sort())
      await db.query('INSERT INTO help_collection(name,description,icon) VALUES($1,$2,$3)', [locales.en.name, locales.en.description, key === 'gettingStarted' ? 'rocket' : 'settings-2'])
    }
    await db.exec(`UPDATE help_collection SET locales='{"ja":{"name":"専用アカウント"}}' WHERE icon='settings-2';
      INSERT INTO help_collection VALUES ('Getting started','Our own introduction','rocket','{}')`)
    const sql = await readFile(new URL('../server/db/migrations/0025_sample_collection_locales.sql', import.meta.url), 'utf8')
    await db.exec(sql)
    await db.exec(sql)
    const { rows } = await db.query<{ name: string; locales: typeof translations.gettingStarted }>('SELECT name, locales FROM help_collection ORDER BY description')
    assert.deepEqual(rows[0]?.locales, {})
    assert.deepEqual(rows[1]?.locales, translations.gettingStarted)
    assert.deepEqual(rows[2]?.locales.ja, { ...translations.accountBilling.ja, name: '専用アカウント' })
  } finally { await db.close() }
})

test('inbox left-side and right-side messages share unified original/translation state logic', () => {
  const customerUntranslated: InboxTranslatableItem = {
    id: 'msg-cust-raw',
    authorType: 'customer',
    content: { parts: [{ type: 'text', text: '我使用过程中遇到bug了' }] },
  }
  const customerCached: InboxTranslatableItem = {
    id: 'msg-cust-cached',
    authorType: 'customer',
    content: { parts: [{ type: 'text', text: '你好啊' }] },
    translation: {
      locale: 'en',
      sourceLocale: 'zh',
      translatedParts: [{ type: 'text', text: 'Hello' }],
    },
  }
  const staffCached: InboxTranslatableItem = {
    id: 'msg-staff-cached',
    authorType: 'staff',
    content: { parts: [{ type: 'text', text: '有什么问题吗？' }] },
    translation: {
      locale: 'en',
      sourceLocale: 'zh',
      translatedParts: [{ type: 'text', text: 'What is the problem?' }],
    },
  }
  const sameLocaleItem: InboxTranslatableItem = {
    id: 'msg-same-locale',
    authorType: 'staff',
    content: { parts: [{ type: 'text', text: 'All set!' }] },
    translation: {
      locale: 'en',
      sourceLocale: 'en',
      translatedParts: [{ type: 'text', text: 'All set!' }],
    },
  }
  const noteItem: InboxTranslatableItem = {
    id: 'msg-note',
    authorType: 'internal_note',
    content: { parts: [{ type: 'text', text: '内部备注' }] },
  }

  // Both untranslated and toggled-to-original cached messages resolve uniformly to `showing_original`
  assert.deepEqual(
    resolveMessageLanguageState(customerUntranslated, {
      workingLocale: 'en',
      plainText: '我使用过程中遇到bug了',
      isShowingOriginal: false,
      autoTranslateIncoming: true,
      isManuallyTranslated: false,
    }),
    { kind: 'showing_original', sourceLocale: null, targetLocale: 'en' },
  )
  assert.deepEqual(
    resolveMessageLanguageState(customerCached, {
      workingLocale: 'en',
      plainText: '你好啊',
      isShowingOriginal: true,
      autoTranslateIncoming: true,
      isManuallyTranslated: false,
    }),
    { kind: 'showing_original', sourceLocale: 'zh', targetLocale: 'en' },
  )

  // Right-side staff messages follow the exact same logic as left-side customer messages
  for (const item of [customerCached, staffCached]) {
    assert.equal(
      showsWorkingTranslation(item, {
        workingLocale: 'en',
        isShowingOriginal: false,
        autoTranslateIncoming: true,
        isManuallyTranslated: false,
      }),
      true,
    )
    assert.deepEqual(
      resolveMessageLanguageState(item, {
        workingLocale: 'en',
        plainText: 'x',
        isShowingOriginal: false,
        autoTranslateIncoming: true,
        isManuallyTranslated: false,
      }),
      { kind: 'showing_translation', sourceLocale: 'zh', targetLocale: 'en' },
    )
    // When autoTranslateIncoming is off, staff messages default to original until manually translated
    assert.equal(
      showsWorkingTranslation(item, {
        workingLocale: 'en',
        isShowingOriginal: false,
        autoTranslateIncoming: false,
        isManuallyTranslated: false,
      }),
      false,
    )
    assert.deepEqual(
      resolveMessageLanguageState(item, {
        workingLocale: 'en',
        plainText: 'x',
        isShowingOriginal: false,
        autoTranslateIncoming: false,
        isManuallyTranslated: false,
      }),
      { kind: 'showing_original', sourceLocale: 'zh', targetLocale: 'en' },
    )
    // Manual translation shows translation; toggling original hides it again
    assert.equal(
      showsWorkingTranslation(item, {
        workingLocale: 'en',
        isShowingOriginal: false,
        autoTranslateIncoming: false,
        isManuallyTranslated: true,
      }),
      true,
    )
    assert.equal(
      showsWorkingTranslation(item, {
        workingLocale: 'en',
        isShowingOriginal: true,
        autoTranslateIncoming: true,
        isManuallyTranslated: true,
      }),
      false,
    )
  }

  // Same-locale and internal_note items show no language action
  assert.equal(
    resolveMessageLanguageState(sameLocaleItem, {
      workingLocale: 'en',
      plainText: 'All set!',
      isShowingOriginal: false,
      autoTranslateIncoming: true,
      isManuallyTranslated: false,
    }).kind,
    'none',
  )
  assert.equal(
    resolveMessageLanguageState(noteItem, {
      workingLocale: 'en',
      plainText: '内部备注',
      isShowingOriginal: false,
      autoTranslateIncoming: true,
      isManuallyTranslated: false,
    }).kind,
    'none',
  )
})

test('portal feedback translation badge hides "translated from" when viewing original and checks all fields', () => {
  const translatedPost = {
    status: 'ready' as const,
    sourceLocale: 'en',
    payload: {
      title: '请添加深色模式',
      excerpt: '请添加深色模式',
    },
  }

  // Showing translation -> shows "translated from en"
  assert.equal(
    hasDistinctFeedbackTranslation(translatedPost, 'zh', { title: 'please add dark mode', excerpt: 'please add dark mode' }),
    true,
  )
  assert.deepEqual(
    resolveFeedbackBadgeState(translatedPost, {
      activeLocale: 'zh',
      isShowingOriginal: false,
      original: { title: 'please add dark mode', excerpt: 'please add dark mode' },
    }),
    { kind: 'showing_translation', sourceLocale: 'en' },
  )

  // Switched to original -> still has translation (so "Show translation" stays visible), but badge state is showing_original
  assert.deepEqual(
    resolveFeedbackBadgeState(translatedPost, {
      activeLocale: 'zh',
      isShowingOriginal: true,
      original: { title: 'please add dark mode', excerpt: 'please add dark mode' },
    }),
    { kind: 'showing_original', sourceLocale: 'en' },
  )

  // Unchanged technical title ("SSO") with translated excerpt/content is still detected as translated
  const unchangedTitleEntry = {
    status: 'ready' as const,
    sourceLocale: 'en',
    payload: {
      title: 'SSO',
      excerpt: '使用 SAML 登录时报错。',
    },
  }
  assert.equal(
    hasDistinctFeedbackTranslation(unchangedTitleEntry, 'zh', {
      title: 'SSO',
      excerpt: 'Login fails when using SAML.',
    }),
    true,
  )

  // Non-UI source language (e.g. Dutch 'nl') preserves its language code
  const dutchComment = {
    status: 'ready' as const,
    sourceLocale: 'nl',
    payload: { content: 'We would love this feature too.' },
  }
  assert.deepEqual(
    resolveFeedbackBadgeState(dutchComment, {
      activeLocale: 'en',
      isShowingOriginal: false,
      original: { content: 'Wij willen deze functie ook graag.' },
    }),
    { kind: 'showing_translation', sourceLocale: 'nl' },
  )

  // Same locale or identical text returns false / null
  assert.equal(
    hasDistinctFeedbackTranslation(
      { status: 'ready', sourceLocale: 'zh', payload: { title: '你好' } },
      'zh',
      { title: '你好' },
    ),
    false,
  )
  assert.equal(
    resolveFeedbackBadgeState(
      { status: 'ready', sourceLocale: 'en', payload: { title: 'SSO' } },
      { activeLocale: 'zh', isShowingOriginal: false, original: { title: 'SSO' } },
    ),
    null,
  )
})

test('inbox customerLocale derives from detected customer messages, ignores widget UI locale, and survives polling & AI replies', async () => {
  // Pure client-side derivation: customer Arabic sourceLocale overrides stale 'en' and ignores AI/staff items
  assert.equal(
    deriveConversationCustomerLocale(
      [
        { authorType: 'customer', translation: { locale: 'zh', sourceLocale: 'ar', translatedParts: [] } },
        { authorType: 'agent', translation: { locale: 'zh', sourceLocale: 'en', translatedParts: [] } },
      ],
      'en',
    ),
    'ar',
  )
  assert.equal(deriveConversationCustomerLocale([], 'ar'), 'ar')
  assert.equal(deriveConversationCustomerLocale([], null), null)

  // Real PGlite integration test for readInbox (initial + afterSeq polling) and listConversations
  const db = new PGlite()
  const pool = {
    query: (text: string, params?: unknown[]) => db.query(text, params),
    connect: async () => ({
      query: (text: string, params?: unknown[]) => db.query(text, params),
      release() {},
    }),
  }
  const runtime = { pool } as unknown as InboxRuntime
  const convId = '11111111-1111-4111-8111-111111111111'
  const orgId = 'org-ar-test'
  const customerId = 'cust-ar-1'
  const staffId = 'staff-zh-1'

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
    // Customer opened English-UI widget ("user".locale = 'en') but wrote in Arabic!
    await db.query('INSERT INTO "user"(id, name, locale, is_anonymous) VALUES ($1, $2, $3, true)', [customerId, 'Guest 53d0', 'en'])
    await db.query('INSERT INTO "user"(id, name, locale, is_anonymous) VALUES ($1, $2, $3, false)', [staffId, 'Staff', 'zh'])
    await db.query(
      `INSERT INTO conversation(id, org_id, user_id, status, title, preview_text, last_seq)
       VALUES ($1, $2, $3, 'open', 'QA1210', 'QA1210', 2)`,
      [convId, orgId, customerId],
    )
    await db.query(
      `INSERT INTO conversation_item(id, conversation_id, seq, author_type, author_user_id, content)
       VALUES
         ('item-cust-1', $1, 1, 'customer', $2, '{"parts":[{"type":"text","text":"مرحبا، لدي مشكلة في التصدير"}]}'::jsonb),
         ('item-ai-2', $1, 2, 'agent', NULL, '{"parts":[{"type":"text","text":"Transferred to human support."}]}'::jsonb)`,
      [convId, customerId],
    )

    // 1. Before any message translation exists: customerLocale must be null (NOT Widget UI 'en')
    const beforeDetail = await readInbox(runtime, orgId, convId, pageInput.parse({ locale: 'zh' }), staffId)
    assert.equal(beforeDetail.conversation.customerLocale, null)
    const beforeList = await listConversations(runtime, orgId, listInput.parse({ queue: 'all', status: 'all', locale: 'zh' }), staffId)
    assert.equal(beforeList.items[0]?.customerLocale, null)

    // 2. Once customer message #1 is translated (even under another locale 'en') with source_locale = 'ar':
    await db.query(
      `INSERT INTO content_translation(entity_type, entity_id, locale, org_id, source_locale, source_hash, status, payload)
       VALUES ('conversation_item', 'item-cust-1', 'en', $1, 'ar', 'hash1', 'ready', '{"parts":[{"type":"text","text":"Hello, I have an export issue"}]}'::jsonb)`,
      [orgId],
    )

    const initialDetail = await readInbox(runtime, orgId, convId, pageInput.parse({ locale: 'zh' }), staffId)
    assert.equal(initialDetail.conversation.customerLocale, 'ar')

    // 3. Incremental polling (?afterSeq=2) returns 0 items yet MUST still return customerLocale === 'ar'
    const polledDetail = await readInbox(runtime, orgId, convId, pageInput.parse({ afterSeq: 2, locale: 'zh' }), staffId)
    assert.equal(polledDetail.items.length, 0)
    assert.equal(polledDetail.conversation.customerLocale, 'ar')

    // 4. listConversations MUST still return 'ar' even though latest seq=2 is author_type='agent'
    const afterList = await listConversations(runtime, orgId, listInput.parse({ queue: 'all', status: 'all', locale: 'zh' }), staffId)
    assert.equal(afterList.items[0]?.customerLocale, 'ar')
  } finally {
    await db.close()
  }
})

test('portal UGC defaults to original with on-demand translate button while dashboard auto-translates by default', () => {
  const cachedEnToZh = {
    status: 'ready' as const,
    sourceLocale: 'en',
    payload: { title: '请添加深色模式', excerpt: '请添加深色模式' },
  }
  const sameLocaleZh = {
    status: 'ready' as const,
    sourceLocale: 'zh',
    payload: { title: '请添加深色模式', excerpt: '请添加深色模式' },
  }
  const raw = { title: 'please add dark mode', excerpt: 'please add dark mode' }

  // Portal (isDashboard=false): defaults to original EVEN WHEN cached translation exists
  assert.equal(
    shouldDisplayFeedbackTranslation(cachedEnToZh, {
      activeLocale: 'zh',
      isDashboard: false,
      isRequested: false,
      isShowingOriginal: false,
      original: raw,
    }),
    false,
  )
  // Portal shows translate button when uncached or distinct cached translation exists, hides when same-locale
  assert.equal(
    canOfferFeedbackTranslation(undefined, { activeLocale: 'zh', localeEnabled: true, original: raw }),
    true,
  )
  assert.equal(
    canOfferFeedbackTranslation(cachedEnToZh, { activeLocale: 'zh', localeEnabled: true, original: raw }),
    true,
  )
  assert.equal(
    canOfferFeedbackTranslation(sameLocaleZh, { activeLocale: 'zh', localeEnabled: true, original: { title: '请添加深色模式', excerpt: '请添加深色模式' } }),
    false,
  )
  // Portal displays translation only after visitor explicitly clicks translate (isRequested=true)
  assert.equal(
    shouldDisplayFeedbackTranslation(cachedEnToZh, {
      activeLocale: 'zh',
      isDashboard: false,
      isRequested: true,
      isShowingOriginal: false,
      original: raw,
    }),
    true,
  )
  // Portal switches back to original when visitor clicks "Show original"
  assert.equal(
    shouldDisplayFeedbackTranslation(cachedEnToZh, {
      activeLocale: 'zh',
      isDashboard: false,
      isRequested: true,
      isShowingOriginal: true,
      original: raw,
    }),
    false,
  )

  // Dashboard (isDashboard=true): auto-displays translation by default without manual click
  assert.equal(
    shouldDisplayFeedbackTranslation(cachedEnToZh, {
      activeLocale: 'zh',
      isDashboard: true,
      isRequested: false,
      isShowingOriginal: false,
      original: raw,
    }),
    true,
  )
  assert.equal(
    shouldDisplayFeedbackTranslation(cachedEnToZh, {
      activeLocale: 'zh',
      isDashboard: true,
      isRequested: false,
      isShowingOriginal: true,
      original: raw,
    }),
    false,
  )

  // Heuristic same-language detection hides redundant translate button even before DB cache exists
  assert.equal(looksLikeLocale('我也非常需要深色模式，晚上看白底太刺眼了！', 'zh'), true)
  assert.equal(
    canOfferFeedbackTranslation(undefined, {
      activeLocale: 'zh',
      localeEnabled: true,
      original: { content: '我也非常需要深色模式，晚上看白底太刺眼了！' },
    }),
    false,
  )
  assert.equal(
    canOfferFeedbackTranslation(undefined, {
      activeLocale: 'zh',
      localeEnabled: true,
      original: { title: 'please add dark mode', excerpt: 'Please add dark mode support.' },
    }),
    true,
  )
  assert.equal(
    canOfferFeedbackTranslation(undefined, {
      activeLocale: 'en',
      localeEnabled: true,
      original: { title: 'please add dark mode', excerpt: 'Please add dark mode support for late night reading.' },
    }),
    false,
  )
  // Japanese with Kana is NOT Chinese on /zh, and IS Japanese on /ja
  assert.equal(
    canOfferFeedbackTranslation(undefined, {
      activeLocale: 'zh',
      localeEnabled: true,
      original: { title: 'ダークモードのショートカットキー対応' },
    }),
    true,
  )
  assert.equal(
    canOfferFeedbackTranslation(undefined, {
      activeLocale: 'ja',
      localeEnabled: true,
      original: { title: 'ダークモードのショートカットキー対応' },
    }),
    false,
  )
  assert.equal(looksLikeLocale('다크 모드를 추가해 주세요.', 'ko'), true)
  assert.equal(looksLikeLocale('Пожалуйста, добавьте темную тему.', 'ru'), true)
})

test('markdown editor toolbar labels localize all fields across non-zh/en locales and app/ has no hardcoded en-US editor/date props', async () => {
  for (const loc of ['ko', 'ja'] as const) {
    const messages = JSON.parse(
      await readFile(new URL(`../i18n/locales/${loc}.json`, import.meta.url), 'utf8'),
    ) as { markdownEditor: Record<string, string> }
    const labels = buildToolbarLabels(key => messages.markdownEditor[key]!, loc)
    assert.equal(labels.crop, messages.markdownEditor.cropAndUpload)
    assert.equal(labels.url, messages.markdownEditor.imageLink)
    assert.equal(labels.address, messages.markdownEditor.enterLink)
    assert.equal(labels.save, messages.markdownEditor.save)
    assert.equal(labels.fullscreen, messages.markdownEditor.fullscreen)
    assert.equal(labels.pageFullscreen, messages.markdownEditor.pageFullscreen)
    assert.equal(labels.editLink, messages.markdownEditor.editLink)
    assert.equal(labels.unlink, messages.markdownEditor.unlink)
    assert.equal(labels.openLink, messages.markdownEditor.openLink)
    assert.equal(labels.linkActions, messages.markdownEditor.linkActions)
    assert.equal(labels.count, messages.markdownEditor.characterCount)
  }

  async function walk(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walk(full)))
      else if (entry.name.endsWith('.vue') || entry.name.endsWith('.ts')) out.push(full)
    }
    return out
  }

  const appRoot = new URL('../app', import.meta.url).pathname
  const files = await walk(appRoot)
  const violations: string[] = []
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    if (/language\s*=\s*["']en-US["']/.test(text)) {
      violations.push(`hardcoded language="en-US" in ${file}`)
    }
    if (/Intl\.DateTimeFormat\(\s*['"]en-US['"]/.test(text) || /toLocaleDateString\(\s*['"]en-US['"]/.test(text)) {
      violations.push(`hardcoded en-US date formatter in ${file}`)
    }
    if (/from\s+['"]\.\.\/.*shared\//.test(text)) {
      violations.push(`relative shared/ import in app/: ${file}`)
    }
  }
  assert.deepEqual(violations, [])
})
