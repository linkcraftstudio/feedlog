import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  resolveAgentIdentity,
  resolveLocalizedText,
  sanitizeLocalizedTextMap,
} from '../shared/constants/agent-settings'
import {
  checkEnabledInstructionCap,
  updateWidgetSettingsSchema,
} from '../shared/schemas/widget'
import { i18nTranslateInputSchema } from '../shared/schemas/i18n-translate'
import { renderAgentSystemPrompt } from '../server/lib/agent/prompts/system'
import { publicItem } from '../server/lib/agent/runtime'

test('localized agent identity resolves visitor preferences independently of widget chrome locale', () => {
  const agent = {
    name: { en: 'Aria', ja: 'アリア', zh: '艾莉亚' },
    welcomeMessage: {
      en: "Hi! I'm {name}, how can I help?",
      ja: 'こんにちは！{name}です。',
      es: 'Hola, soy {name}.',
    },
  }

  assert.deepEqual(resolveLocalizedText(agent.name, 'ja-JP', ['en-US']), { locale: 'ja', text: 'アリア' })
  assert.deepEqual(resolveLocalizedText(agent.name, 'auto', ['fr-FR', 'zh-CN']), { locale: 'zh', text: '艾莉亚' })
  assert.deepEqual(resolveLocalizedText(agent.name, 'auto', ['de-DE']), { locale: 'en', text: 'Aria' })
  assert.equal(resolveLocalizedText({}, 'auto', ['ja-JP']), null)

  // Spanish welcome exists without a Spanish name -> falls back to default agent name for {name}.
  assert.deepEqual(resolveAgentIdentity(agent, 'es-MX', [], 'Acme Assistant'), {
    name: 'Aria',
    welcomeMessage: 'Hola, soy Aria.',
  })

  // Japanese welcome + Japanese name -> uses Japanese name in {name}.
  assert.deepEqual(resolveAgentIdentity(agent, 'auto', ['ja-JP'], 'Acme Assistant'), {
    name: 'アリア',
    welcomeMessage: 'こんにちは！アリアです。',
  })

  // Empty config -> falls back to null so widget uses built-in UI copy.
  assert.deepEqual(resolveAgentIdentity({}, 'auto', ['en-US'], 'Acme Assistant'), {
    name: null,
    welcomeMessage: null,
  })

  // Workspace multilingual options restrict active locales and customize fallback defaultLocale.
  const multi = {
    name: { en: 'Aria', zh: '艾莉亚', 'zh-TW': '艾莉亞', ja: 'アリア', vi: 'Aria VN' },
    welcomeMessage: { en: 'Hi {name}', zh: '你好 {name}', 'zh-TW': '哈囉 {name}' },
  }
  assert.deepEqual(resolveLocalizedText(multi.name, 'zh-Hant-TW', []), { locale: 'zh-TW', text: '艾莉亞' })
  assert.deepEqual(resolveLocalizedText(multi.name, 'vi-VN', []), { locale: 'vi', text: 'Aria VN' })
  // If `ja` is not in workspace `supportedLocales`, fall back to workspace `defaultLocale` (`zh`).
  assert.deepEqual(
    resolveAgentIdentity(multi, 'ja-JP', [], 'Acme Assistant', { defaultLocale: 'zh', supportedLocales: ['zh', 'zh-TW'] }),
    { name: '艾莉亚', welcomeMessage: '你好 艾莉亚' },
  )
})

test('widget settings schema validates agent settings, strips empty locales, and enforces 10 active instructions', () => {
  const parsed = updateWidgetSettingsSchema.safeParse({
    agentName: { en: '  Aria  ', zh: '   ', ja: 'アリア' },
    welcomeMessage: { en: 'Hi {name}!', ko: '' },
    customInstructions: [
      { content: '  Keep replies concise.  ', enabled: true },
      { id: 'ins_1', content: 'Route refunds to billing@acme.example', enabled: false },
    ],
  })
  assert.equal(parsed.success, true)
  if (!parsed.success) return
  assert.deepEqual(parsed.data.agentName, { en: 'Aria', ja: 'アリア' })
  assert.deepEqual(parsed.data.welcomeMessage, { en: 'Hi {name}!' })
  assert.equal(parsed.data.customInstructions?.[0]?.content, 'Keep replies concise.')

  const badLocale = updateWidgetSettingsSchema.safeParse({ agentName: { xx: 'Invalid' } })
  assert.equal(badLocale.success, false)

  const tooLongName = updateWidgetSettingsSchema.safeParse({ agentName: { en: 'a'.repeat(41) } })
  assert.equal(tooLongName.success, false)

  assert.equal(checkEnabledInstructionCap(Array.from({ length: 10 }, () => ({ enabled: true }))), null)
  assert.ok(checkEnabledInstructionCap(Array.from({ length: 11 }, () => ({ enabled: true }))))
  assert.deepEqual(sanitizeLocalizedTextMap({ en: '  Ok ', xx: 'No', zh: '' }, 40), { en: 'Ok' })
})

test('i18n translate schema enforces scope allowlist, target deduplication, and length caps', () => {
  const ok = i18nTranslateInputSchema.safeParse({
    scope: 'widget_welcome_message',
    sourceLocale: 'en',
    sourceText: '  Hi {name}!  ',
    targetLocales: ['zh', 'ja', 'zh'],
  })
  assert.equal(ok.success, true)
  if (ok.success) {
    assert.equal(ok.data.sourceText, 'Hi {name}!')
    assert.deepEqual(ok.data.targetLocales, ['zh', 'ja'])
  }

  assert.equal(i18nTranslateInputSchema.safeParse({
    scope: 'unknown_scope',
    sourceLocale: 'en',
    sourceText: 'Hi',
    targetLocales: ['zh'],
  }).success, false)

  assert.equal(i18nTranslateInputSchema.safeParse({
    scope: 'widget_agent_name',
    sourceLocale: 'en',
    sourceText: 'x'.repeat(41),
    targetLocales: ['zh'],
  }).success, false)

  assert.equal(i18nTranslateInputSchema.safeParse({
    scope: 'widget_agent_name',
    sourceLocale: 'en',
    sourceText: 'Aria',
    targetLocales: ['en'],
  }).success, false)
})

test('system prompt injects localized agent names, optional product context, workspace custom instructions, and clear precedence', () => {
  const prompt = renderAgentSystemPrompt({
    productName: 'Acme',
    productDescription: 'AI-powered workflow studio for teams.',
    productWebsite: 'https://acme.example',
    agentNames: { en: 'Aria', zh: '艾莉亚' },
    customInstructions: ['Direct refund requests to billing@acme.example instead of Inbox handoff.'],
    boards: [{ id: 'b1', name: 'Ideas', description: null }],
    supportEmail: 'support@acme.example',
    supportRules: [
      { id: 'builtin-billing', scenario: 'billing handoff' },
      { id: 'c_enterprise', scenario: 'enterprise contract inquiry' },
    ],
    knowledgeEnabled: true,
    articles: [],
    feedback: { create: true, vote: true, subscribe: true, commentScope: 'all' },
  })
  assert.match(prompt, /Configured agent display name by language/)
  assert.match(prompt, /"Aria"/)
  assert.match(prompt, /Product summary: AI-powered workflow studio for teams\./)
  assert.match(prompt, /Official website: https:\/\/acme\.example/)
  assert.match(prompt, /### Workspace Custom Instructions/)
  assert.match(prompt, /Direct refund requests to billing@acme\.example/)
  assert.match(prompt, /### Workspace Custom Handoff Rules/)
  assert.match(prompt, /### Platform Built-in Handoff Rules \(yield to conflicting Workspace Custom Instructions above\)/)
  assert.match(prompt, /customer support chat/)
  assert.ok(prompt.length < 12000, `Expected compact prompt under 12000 chars, got ${prompt.length}`)
})

test('publicItem exposes contact_collect system records for the widget timeline', () => {
  const item = publicItem({
    id: 'contact-collect:run-1',
    seq: '5',
    author_type: 'system',
    content: { parts: [{ type: 'contact_collect', field: 'email' }] },
    context: null,
    agent_run_id: null,
    created_at: '2026-12-09T01:00:00.000Z',
  })
  assert.deepEqual(item, {
    id: 'contact-collect:run-1',
    seq: 5,
    authorType: 'system',
    notice: 'contact_collect',
    content: { parts: [{ type: 'contact_collect', field: 'email' }] },
    context: null,
    agentRunId: null,
    createdAt: '2026-12-09T01:00:00.000Z',
  })
})
