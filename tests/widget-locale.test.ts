import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SUPPORTED_LOCALE_CODES } from '../shared/constants/locales'
import { resolveWidgetLocale, widgetLocaleRequest } from '../shared/utils/widget-locale'

test('default embed resolves browser languages across all 12 supported locales', () => {
  const input = widgetLocaleRequest(undefined, '/widget/embed')
  assert.equal(input, 'auto')
  assert.equal(resolveWidgetLocale(input, ['zh-CN', 'en-US']), 'zh')
  assert.equal(resolveWidgetLocale(input, ['en-US', 'zh-CN']), 'en')
  assert.equal(resolveWidgetLocale(input, ['fr-FR', 'ko-KR']), 'fr')
  assert.equal(resolveWidgetLocale(input, ['ja-JP']), 'ja')
  assert.equal(resolveWidgetLocale(input, ['de-DE']), 'de')
  assert.equal(resolveWidgetLocale(input, ['pt-BR']), 'pt')
  assert.equal(resolveWidgetLocale(input, ['ru-RU']), 'ru')
  assert.equal(resolveWidgetLocale(input, ['it-IT']), 'it')
  assert.equal(resolveWidgetLocale(input, ['vi-VN']), 'vi')
  assert.equal(resolveWidgetLocale(input, ['ar-SA', 'th-TH']), 'en')
})

test('explicit embed paths resolve all 12 locales, while an SDK locale overrides the route', () => {
  assert.equal(resolveWidgetLocale(widgetLocaleRequest(undefined, '/zh/widget/embed'), ['en']), 'zh')
  assert.equal(resolveWidgetLocale(widgetLocaleRequest(undefined, '/zh-tw/widget/embed'), ['en']), 'zh-TW')
  assert.equal(resolveWidgetLocale(widgetLocaleRequest(undefined, '/ja/widget/embed'), ['en']), 'ja')
  assert.equal(resolveWidgetLocale(widgetLocaleRequest('en', '/zh/widget/embed'), ['zh']), 'en')
  assert.equal(resolveWidgetLocale(widgetLocaleRequest('auto', '/zh/widget/embed'), ['en']), 'en')
  assert.equal(widgetLocaleRequest(['zh', 'en'], '/widget/embed'), 'auto')
})

test('regional tags map Traditional vs Simplified Chinese and respect supportedLocales/defaultLocale', () => {
  for (const tag of ['zh-TW', 'zh-Hant', 'zh-HK', 'ZH-mo']) {
    assert.equal(resolveWidgetLocale(tag, ['en']), 'zh-TW')
  }
  for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans']) {
    assert.equal(resolveWidgetLocale(tag, ['en']), 'zh')
  }
  for (const code of SUPPORTED_LOCALE_CODES) {
    assert.equal(resolveWidgetLocale(code, []), code)
  }
  assert.equal(resolveWidgetLocale('unsupported', ['en']), 'en')
  assert.equal(resolveWidgetLocale('auto', []), 'en')

  // Respect tenant supportedLocales & defaultLocale fallback
  assert.equal(
    resolveWidgetLocale('auto', ['fr-FR', 'ja-JP'], { supportedLocales: ['en', 'ja'], defaultLocale: 'en' }),
    'ja',
  )
  assert.equal(
    resolveWidgetLocale('fr', ['en'], { supportedLocales: ['en', 'zh'], defaultLocale: 'zh' }),
    'zh',
  )
})
