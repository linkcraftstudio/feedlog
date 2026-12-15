export const AGENT_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type AgentReasoningEffort = (typeof AGENT_REASONING_EFFORTS)[number]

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
