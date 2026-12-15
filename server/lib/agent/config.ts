import { createOpenAI } from '@ai-sdk/openai'

export const AGENT_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type AgentReasoningEffort = (typeof AGENT_REASONING_EFFORTS)[number]

export const AGENT_API_MODES = ['responses', 'chat'] as const
export type AgentApiMode = (typeof AGENT_API_MODES)[number]

function isDefaultReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^openai\//, '')
  if (/^gpt-5(?:\.\d+)?-chat(?:-|$)/.test(normalized)) return false
  return /^(?:gpt-[56](?:\.\d+)?(?:-[a-z0-9]+)*|o[134](?:-[a-z0-9]+)*)(?:-\d{4}-\d{2}-\d{2})?$/.test(normalized)
}

export function resolveAgentMaxSteps(value: string | undefined): number {
  const defaultSteps = 12
  if (value === undefined) return defaultSteps

  const normalized = value.trim()
  const steps = Number(normalized)
  return /^\d+$/.test(normalized) && Number.isSafeInteger(steps) && steps > 0
    ? steps
    : defaultSteps
}

export function resolveAgentReasoningEffort(value: string | undefined, model?: string): AgentReasoningEffort | undefined {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'off' || normalized === 'default') return undefined
  if (normalized && (AGENT_REASONING_EFFORTS as readonly string[]).includes(normalized)) {
    return normalized as AgentReasoningEffort
  }
  if (model === undefined || isDefaultReasoningModel(model)) return 'low'
  return undefined
}

export function resolveAgentApiMode(value: string | undefined, model: string): AgentApiMode {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'responses' || normalized === 'chat') return normalized
  // Direct OpenAI GPT-6+ models (without a gateway provider prefix like "openai/")
  // require /v1/responses when function tools and reasoning are combined.
  return /^gpt-6(?:\.\d+)?(?:-[a-z0-9]+)*(?:-\d{4}-\d{2}-\d{2})?$/i.test(model.trim())
    ? 'responses'
    : 'chat'
}

export function sanitizeStatelessResponsesBody(rawBody: string): string {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>
  } catch {
    return rawBody
  }
  if (parsed.store !== false || !Array.isArray(parsed.input)) return rawBody

  // Multi-key / multi-Azure relays (e.g. New API) can route sequential tool steps
  // to different upstream accounts, where neither server-side item_reference IDs
  // nor account-encrypted reasoning items can be verified. Keep tool call/output
  // items intact and omit upstream-bound reasoning blobs and assistant item IDs.
  parsed.input = parsed.input
    .filter(item => !(item && typeof item === 'object' && (item as Record<string, unknown>).type === 'reasoning'))
    .map((item) => {
      if (!item || typeof item !== 'object') return item
      const record = item as Record<string, unknown>
      if (record.role === 'assistant' && 'id' in record) {
        const { id: _omitted, ...rest } = record
        return rest
      }
      return item
    })

  if (Array.isArray(parsed.include)) {
    const filtered = parsed.include.filter(entry => entry !== 'reasoning.encrypted_content')
    if (filtered.length > 0) parsed.include = filtered
    else delete parsed.include
  }

  return JSON.stringify(parsed)
}

function createStatelessResponsesFetch(): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/responses') && typeof init?.body === 'string') {
      return fetch(input, { ...init, body: sanitizeStatelessResponsesBody(init.body) })
    }
    return fetch(input, init)
  }
}

export function createAgentModel(options: {
  model: string
  apiKey: string
  baseURL?: string
  apiMode?: string
}) {
  const model = options.model.trim()
  const baseURL = (options.baseURL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const mode = resolveAgentApiMode(options.apiMode, model)
  const provider = createOpenAI({
    apiKey: options.apiKey,
    baseURL,
    ...(mode === 'responses' ? { fetch: createStatelessResponsesFetch() } : {}),
  })
  return mode === 'responses' ? provider.responses(model) : provider.chat(model)
}
