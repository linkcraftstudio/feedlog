import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  INBOX_COMMON_LANGUAGES,
  SUPPORTED_LOCALE_CODES,
  SUPPORTED_LOCALES,
  formatLocaleDisplayName,
  getLocaleMeta,
  normalizeLanguageCode,
  normalizeLocale,
} from '../shared/constants/locales'
import {
  mergeMultilingualMetadata,
  resolveLocalizedWelcome,
  resolveMultilingual,
} from '../shared/utils/multilingual'
import { resolveBranding } from '../shared/utils/branding'
import {
  EDITOR_DETECT_MIN_CHARS,
  hasEnoughProseForDetection,
  resolveLocaleMismatch,
  stripNonProse,
} from '../shared/utils/locale-guard'
import { protectMarkdown, restoreMarkdown } from '../server/lib/translation/protect'
import { Singleflight } from '../server/lib/translation/singleflight'

test('SUPPORTED_LOCALES exposes 12 LTR locales and normalizes regional tags', () => {
  assert.equal(SUPPORTED_LOCALES.length, 12)
  assert.equal(SUPPORTED_LOCALE_CODES.length, 12)
  assert.equal(normalizeLocale('zh-TW'), 'zh-TW')
  assert.equal(normalizeLocale('zh_Hant_TW'), 'zh-TW')
  assert.equal(normalizeLocale('zh-HK'), 'zh-TW')
  assert.equal(normalizeLocale('zh-CN'), 'zh')
  assert.equal(normalizeLocale('zh-Hans'), 'zh')
  assert.equal(normalizeLocale('ja-JP'), 'ja')
  assert.equal(normalizeLocale('pt-BR'), 'pt')
  assert.equal(normalizeLocale('ar-SA'), null)
  assert.equal(getLocaleMeta('ja').shortBadge, 'JA')
})

test('resolveMultilingual and mergeMultilingualMetadata preserve defaults and keep defaultLocale enabled', () => {
  const defaults = resolveMultilingual(null)
  assert.equal(defaults.defaultLocale, 'en')
  assert.deepEqual(defaults.supportedLocales, ['en', 'zh'])
  assert.deepEqual(defaults.glossary, [])

  const merged = mergeMultilingualMetadata(
    JSON.stringify({ branding: { primaryColor: '#112233', welcomeTitle: 'Hi' } }),
    {
      defaultLocale: 'ja',
      supportedLocales: ['en', 'zh'],
      glossary: ['FeedLog', 'feedlog', 'SSO'],
      portalI18n: { ja: { welcomeTitle: 'フィードバック', welcomeDescription: 'ご要望をお寄せください' } },
    },
  )
  const resolved = resolveMultilingual(merged)
  assert.equal(resolved.defaultLocale, 'ja')
  assert.deepEqual(resolved.supportedLocales, ['ja', 'en', 'zh'])
  assert.deepEqual(resolved.glossary, ['FeedLog', 'SSO'])

  const welcomeJa = resolveLocalizedWelcome(resolveBranding(merged), resolved, 'ja')
  assert.equal(welcomeJa.welcomeTitle, 'フィードバック')
  const welcomeEn = resolveLocalizedWelcome(resolveBranding(merged), resolved, 'en')
  assert.equal(welcomeEn.welcomeTitle, 'フィードバック')
})

test('stripNonProse, hasEnoughProseForDetection, and resolveLocaleMismatch avoid code noise and respect threshold', () => {
  const codeHeavyEn = [
    '```ts',
    'const 中文注释 = "hello"; // 仅仅在代码块里',
    '```',
    'Configure `FeedLog` using `SSO`.',
  ].join('\n')
  assert.equal(stripNonProse(codeHeavyEn, ['FeedLog', 'SSO']), 'Configure using .')
  assert.equal(hasEnoughProseForDetection(codeHeavyEn, ['FeedLog', 'SSO']), false)

  const longProse = '前往控制面板的设置页面绑定您的自定义域名，系统将在验证通过后自动签发免费证书并同步启用访问与索引功能。'
  assert.equal(EDITOR_DETECT_MIN_CHARS, 40)
  assert.equal(hasEnoughProseForDetection(longProse, ['FeedLog']), true)

  assert.equal(resolveLocaleMismatch('en', 'zh-CN'), 'zh')
  assert.equal(resolveLocaleMismatch('zh-TW', 'zh'), null)
  assert.equal(resolveLocaleMismatch('en', 'en-US'), null)
  assert.equal(resolveLocaleMismatch('zh', 'en'), 'en')
})

test('protectMarkdown and restoreMarkdown preserve code, inline code, links, and bare URLs', () => {
  const src = [
    'Use `POST /api/sso/jwt` or see [SSO Guide](https://docs.example.com/sso?a=1&b=2).',
    '```ts',
    'const token = "secret";',
    '```',
    'Direct URL: https://acme.example.com/callback',
  ].join('\n')

  const { masked, tokens } = protectMarkdown(src)
  assert.ok(!masked.includes('const token'))
  assert.ok(!masked.includes('https://docs.example.com'))
  assert.ok(masked.includes('[SSO Guide]'))

  const translatedMasked = masked.replace('Use', '使用').replace('or see', '或查看').replace('Direct URL:', '直链：')
  const restored = restoreMarkdown(translatedMasked, tokens)
  assert.equal(restored.intact, true)
  assert.ok(restored.text.includes('`POST /api/sso/jwt`'))
  assert.ok(restored.text.includes('const token = "secret";'))
  assert.ok(restored.text.includes('https://docs.example.com/sso?a=1&b=2'))
  assert.ok(restored.text.includes('https://acme.example.com/callback'))
})

test('Singleflight deduplicates concurrent calls per key and releases after finish', async () => {
  const sf = new Singleflight()
  let calls = 0
  const run = () => sf.run('post:1:ja', async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 20))
    return 'ok'
  })
  const results = await Promise.all([run(), run(), run()])
  assert.deepEqual(results, ['ok', 'ok', 'ok'])
  assert.equal(calls, 1)
  assert.equal(sf.size, 0)

  await sf.run('post:1:ja', async () => {
    calls++
    return 'again'
  })
  assert.equal(calls, 2)
})

test('formatLocaleDisplayName renders language names in the viewer locale', () => {
  assert.ok(formatLocaleDisplayName('zh', 'es').toLowerCase().includes('chino'))
  assert.ok(formatLocaleDisplayName('zh', 'en').includes('Chinese'))
  assert.equal(formatLocaleDisplayName('ja', 'zh'), '日语')
  assert.equal(formatLocaleDisplayName('zh-TW', 'en').includes('Traditional'), true)
  assert.equal(formatLocaleDisplayName('unknown', 'en'), 'unknown')
})

test('Inbox & Widget accept any valid BCP-47 language beyond the 12 UI locales', () => {
  assert.equal(normalizeLanguageCode('th-TH'), 'th')
  assert.equal(normalizeLanguageCode('ar-SA'), 'ar')
  assert.equal(normalizeLanguageCode('nl-NL'), 'nl')
  assert.equal(normalizeLanguageCode('fil-PH'), 'tl')
  assert.equal(normalizeLanguageCode('unknown'), null)

  assert.equal(formatLocaleDisplayName('th', 'zh'), '泰语')
  assert.equal(formatLocaleDisplayName('ar', 'en'), 'Arabic')

  assert.ok(INBOX_COMMON_LANGUAGES.length >= 70)
  const seenCodes = new Set(INBOX_COMMON_LANGUAGES.map(l => l.code))
  assert.equal(seenCodes.size, INBOX_COMMON_LANGUAGES.length)
  for (const item of INBOX_COMMON_LANGUAGES) {
    assert.equal(normalizeLanguageCode(item.code), item.code)
  }
})
