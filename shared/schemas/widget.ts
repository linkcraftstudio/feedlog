import { z } from 'zod/v4'
import { CONVERSATION_RETENTION_MAX_DAYS, CONVERSATION_RETENTION_MIN_DAYS } from '../constants/conversation'
import { WIDGET_BUILTIN_RULE_IDS, WIDGET_MAX_ENABLED_RULES, WIDGET_MAX_RULE_LENGTH } from '../constants/widget-rules'
import {
  WIDGET_LAUNCHER_ALIGNMENTS,
  WIDGET_LAUNCHER_CLOSE_BEHAVIORS,
  WIDGET_LAUNCHER_OFFSET_MIN,
} from '../constants/widget-launcher'
import {
  AGENT_INSTRUCTION_MAX_LENGTH,
  AGENT_MAX_ENABLED_INSTRUCTIONS,
  AGENT_NAME_MAX_LENGTH,
  AGENT_WELCOME_MESSAGE_MAX_LENGTH,
  isAgentLocale,
  type LocalizedTextMap,
} from '../constants/agent-settings'

// Handoff rule text goes into the AI system prompt verbatim, so the limits are
// enforced here rather than in the UI alone.
const customRuleSchema = z.object({
  // Absent on a rule the admin just added; the endpoint assigns one.
  id: z.string().optional(),
  scenario: z.string().trim()
    .min(1, 'Rule cannot be empty')
    .max(WIDGET_MAX_RULE_LENGTH, `Rule must be ${WIDGET_MAX_RULE_LENGTH} characters or less`),
  enabled: z.boolean(),
})

function localizedTextMapSchema(maxLength: number, label: string) {
  return z.record(z.string(), z.string()).superRefine((map, ctx) => {
    for (const [locale, raw] of Object.entries(map)) {
      if (!isAgentLocale(locale)) {
        ctx.addIssue({
          code: 'custom',
          path: [locale],
          message: `Unsupported language: ${locale}`,
        })
        continue
      }
      if (raw.trim().length > maxLength) {
        ctx.addIssue({
          code: 'custom',
          path: [locale],
          message: `${label} (${locale}) must be ${maxLength} characters or less`,
        })
      }
    }
  }).transform((map): LocalizedTextMap => {
    const clean: LocalizedTextMap = {}
    for (const [locale, raw] of Object.entries(map)) {
      if (!isAgentLocale(locale)) continue
      const trimmed = raw.trim()
      if (trimmed) clean[locale] = trimmed
    }
    return clean
  })
}

const customInstructionSchema = z.object({
  id: z.string().optional(),
  content: z.string().trim()
    .min(1, 'Instruction cannot be empty')
    .max(AGENT_INSTRUCTION_MAX_LENGTH, `Instruction must be ${AGENT_INSTRUCTION_MAX_LENGTH} characters or less`),
  enabled: z.boolean(),
})

export const widgetLauncherConfigSchema = z.object({
  alignment: z.enum(WIDGET_LAUNCHER_ALIGNMENTS),
  bottomOffset: z.int('Offset must be a whole number of pixels')
    .min(WIDGET_LAUNCHER_OFFSET_MIN, `Offset must be at least ${WIDGET_LAUNCHER_OFFSET_MIN}px`),
  sideOffset: z.int('Offset must be a whole number of pixels')
    .min(WIDGET_LAUNCHER_OFFSET_MIN, `Offset must be at least ${WIDGET_LAUNCHER_OFFSET_MIN}px`),
  closeBehavior: z.enum(WIDGET_LAUNCHER_CLOSE_BEHAVIORS),
})

export const updateWidgetSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  // Empty string clears it.
  supportEmail: z.union([z.email('Invalid support email'), z.literal('')]).optional(),
  disabledBuiltins: z.array(z.enum(WIDGET_BUILTIN_RULE_IDS as [string, ...string[]])).optional(),
  // Sent whole: the client posts the current list, not a diff.
  customRules: z.array(customRuleSchema).optional(),
  conversationRetentionDays: z.int('Retention must be a whole number of days')
    .min(CONVERSATION_RETENTION_MIN_DAYS, `Retention must be at least ${CONVERSATION_RETENTION_MIN_DAYS} days`)
    .max(CONVERSATION_RETENTION_MAX_DAYS, `Retention must be ${CONVERSATION_RETENTION_MAX_DAYS} days or less`)
    .optional(),
  launcherConfig: widgetLauncherConfigSchema.optional(),
  agentName: localizedTextMapSchema(AGENT_NAME_MAX_LENGTH, 'Agent name').optional(),
  welcomeMessage: localizedTextMapSchema(AGENT_WELCOME_MESSAGE_MAX_LENGTH, 'Welcome message').optional(),
  customInstructions: z.array(customInstructionSchema).optional(),
})

export type UpdateWidgetSettingsInput = z.infer<typeof updateWidgetSettingsSchema>

// Cross-field check the schema can't express: the cap spans built-ins and custom
// rules, and either half may be absent from a partial update, so the caller
// merges with the stored row first. Returns a message instead of throwing —
// shared/ is imported by the browser too, where h3's createError doesn't exist.
export function checkEnabledRuleCap(
  disabledBuiltins: string[],
  customRules: { enabled: boolean }[],
): string | null {
  const enabled = WIDGET_BUILTIN_RULE_IDS.filter(id => !disabledBuiltins.includes(id)).length
    + customRules.filter(r => r.enabled).length
  return enabled > WIDGET_MAX_ENABLED_RULES
    ? `At most ${WIDGET_MAX_ENABLED_RULES} rules can be enabled`
    : null
}

export function checkEnabledInstructionCap(
  instructions: { enabled: boolean }[],
): string | null {
  const enabled = instructions.filter(item => item.enabled).length
  return enabled > AGENT_MAX_ENABLED_INSTRUCTIONS
    ? `At most ${AGENT_MAX_ENABLED_INSTRUCTIONS} instructions can be enabled`
    : null
}
