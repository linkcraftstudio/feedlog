import OpenAI from 'openai'
import {
  formatLocaleDisplayName,
  getLocaleMeta,
  isSupportedLocale,
  normalizeLanguageCode,
} from '../../../shared/constants/locales'
import { protectMarkdown, restoreMarkdown, type ProtectedText } from './protect'
import { stripNonProse } from '../../../shared/utils/locale-guard'
import { hasSamplePrefix, localizedSamplePrefix } from '../../../shared/utils/sample-prefix'

export class TranslationError extends Error {
  constructor(
    public readonly code: 'not_configured' | 'provider_unavailable' | 'invalid_response',
    message: string,
    public readonly retryable = false,
  ) {
    super(message)
  }
}

export interface TranslationConfig {
  apiKey: string
  baseURL: string
  model: string
}

export function resolveTranslationConfig(): TranslationConfig | null {
  const apiKey = process.env.TRANSLATION_API_KEY || process.env.OPENAI_API_KEY
  if (!apiKey) return null
  const baseURL = (process.env.TRANSLATION_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = process.env.TRANSLATION_MODEL || process.env.OPENAI_TEXT_MODEL || 'gpt-4o-mini'
  return { apiKey, baseURL, model }
}

export function isTranslationConfigured(): boolean {
  return resolveTranslationConfig() !== null
}

export interface TranslateFieldsInput {
  fields: Record<string, string>
  targetLocale: string
  sourceLocale?: string
  glossary?: readonly string[]
  context?: string
  timeoutMs?: number
}

export interface TranslateFieldsResult {
  detectedSourceLocale: string | null
  fields: Record<string, string>
}

function describeLanguageForPrompt(code: string): string {
  const norm = normalizeLanguageCode(code) ?? code
  if (isSupportedLocale(norm)) {
    const meta = getLocaleMeta(norm)
    return `${meta.englishName} (${meta.code}, native name: ${meta.name})`
  }
  const enName = formatLocaleDisplayName(norm, 'en')
  return enName && enName !== norm ? `${enName} (${norm})` : norm
}

export async function translateFields(input: TranslateFieldsInput): Promise<TranslateFieldsResult> {
  const config = resolveTranslationConfig()
  if (!config) {
    throw new TranslationError('not_configured', 'Translation LLM API key is not configured', false)
  }

  const entries = Object.entries(input.fields).filter(([, value]) => value.trim().length > 0)
  if (!entries.length) {
    return { detectedSourceLocale: input.sourceLocale ?? null, fields: { ...input.fields } }
  }

  const protectedMap = new Map<string, ProtectedText>()
  const maskedFields: Record<string, string> = {}
  for (const [key, value] of entries) {
    const p = protectMarkdown(value, { samplePrefixLocale: input.targetLocale })
    protectedMap.set(key, p)
    maskedFields[key] = p.masked
  }

  const targetDesc = describeLanguageForPrompt(input.targetLocale)
  const sourceDesc = input.sourceLocale ? describeLanguageForPrompt(input.sourceLocale) : null
  const glossaryList = input.glossary?.filter(t => t.trim().length > 0) ?? []

  const systemPrompt = [
    'You are a precision software product localization engine.',
    `Translate all string values in the input JSON object into ${targetDesc}.`,
    sourceDesc ? `Source language hint: ${sourceDesc}.` : 'Detect the source language automatically.',
    'Rules:',
    '1. Preserve every placeholder token like [[FL_KEEP_0]], [[FL_KEEP_1]] verbatim without translating, renumbering, or dropping it.',
    '2. Preserve Markdown formatting (headings, bold, lists, line breaks) accurately.',
    'Keep text already in the target language verbatim.',
    glossaryList.length
      ? `3. Never translate or alter these protected terms/names: ${glossaryList.join(', ')}.`
      : '3. Keep brand names, API paths, and product identifiers accurate.',
    '4. Return valid JSON matching: { "detectedSourceLocale": "<BCP-47 short code e.g. en, zh, zh-TW, ja>", "fields": { ...same keys with translated strings... } }.',
  ].join('\n')

  const userPayload = {
    ...(input.context ? { context: input.context } : {}),
    fields: maskedFields,
  }

  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL })

  let raw = ''
  try {
    const response = await client.chat.completions.create(
      {
        model: config.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      },
      { signal: AbortSignal.timeout(input.timeoutMs ?? 8000) },
    )
    raw = response.choices[0]?.message?.content ?? ''
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Translation provider failed'
    throw new TranslationError('provider_unavailable', message, true)
  }

  let parsed: { detectedSourceLocale?: unknown; fields?: Record<string, unknown> }
  try {
    parsed = JSON.parse(raw) as { detectedSourceLocale?: unknown; fields?: Record<string, unknown> }
  } catch {
    throw new TranslationError('invalid_response', 'Translation response was not valid JSON', true)
  }

  if (!parsed || typeof parsed.fields !== 'object' || parsed.fields === null) {
    throw new TranslationError('invalid_response', 'Translation response missing fields object', true)
  }

  const outputFields: Record<string, string> = { ...input.fields }
  for (const [key] of entries) {
    const candidate = parsed.fields[key]
    if (typeof candidate !== 'string' || !candidate.trim()) {
      throw new TranslationError('invalid_response', `Translation response missing field "${key}"`, true)
    }
    const p = protectedMap.get(key)!
    const restored = restoreMarkdown(candidate, p.tokens)
    if (!restored.intact) {
      throw new TranslationError('invalid_response', `Translation response corrupted protected tokens in "${key}"`, true)
    }
    let text = restored.text
    const originalValue = input.fields[key]
    if (hasSamplePrefix(originalValue)) {
      const tag = localizedSamplePrefix(input.targetLocale).trimEnd()
      if (text.startsWith(tag) && text.length > tag.length && !/^\s/.test(text.slice(tag.length))) {
        text = `${tag} ${text.slice(tag.length)}`
      }
    }
    outputFields[key] = text
  }

  const detected = typeof parsed.detectedSourceLocale === 'string'
    ? normalizeLanguageCode(parsed.detectedSourceLocale)
    : null

  return {
    detectedSourceLocale: detected ?? input.sourceLocale ?? null,
    fields: outputFields,
  }
}

export async function detectTextLanguage(input: {
  text: string
  glossary?: readonly string[]
  timeoutMs?: number
}): Promise<string | null> {
  const config = resolveTranslationConfig()
  if (!config) return null

  const cleaned = stripNonProse(input.text, input.glossary).slice(0, 500)
  if (!cleaned) return null

  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL })
  try {
    const response = await client.chat.completions.create(
      {
        model: config.model,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'Detect the primary natural language of the input text. Reply with JSON: { "detectedSourceLocale": "<BCP-47 short code e.g. en, zh, zh-TW, ja, es, fr, de, ko, pt, it, vi, ru or null if uncertain>" }.',
          },
          { role: 'user', content: cleaned },
        ],
      },
      { signal: AbortSignal.timeout(input.timeoutMs ?? 6000) },
    )
    const raw = response.choices[0]?.message?.content ?? ''
    const parsed = JSON.parse(raw) as { detectedSourceLocale?: unknown }
    return typeof parsed?.detectedSourceLocale === 'string'
      ? normalizeLanguageCode(parsed.detectedSourceLocale)
      : null
  } catch {
    return null
  }
}
