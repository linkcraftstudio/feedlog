import { z } from 'zod/v4'
import {
  AGENT_NAME_MAX_LENGTH,
  AGENT_SUPPORTED_LOCALE_CODES,
  AGENT_WELCOME_MESSAGE_MAX_LENGTH,
  type AgentLocale,
} from '../constants/agent-settings'

export const I18N_TRANSLATE_SCOPES = {
  widget_agent_name: {
    maxLength: AGENT_NAME_MAX_LENGTH,
    permission: { feedlog: ['moderate'] as const },
    preservePlaceholders: [] as readonly string[],
    fieldDescription: 'AI support agent display name shown in a chat widget',
  },
  widget_welcome_message: {
    maxLength: AGENT_WELCOME_MESSAGE_MAX_LENGTH,
    permission: { feedlog: ['moderate'] as const },
    preservePlaceholders: ['{name}'] as readonly string[],
    fieldDescription: 'AI support agent opening welcome greeting shown in a chat widget',
  },
} as const

export type I18nTranslateScope = keyof typeof I18N_TRANSLATE_SCOPES

export const I18N_TRANSLATE_SCOPE_LIST = Object.keys(I18N_TRANSLATE_SCOPES) as [I18nTranslateScope, ...I18nTranslateScope[]]

const agentLocaleEnum = z.enum(AGENT_SUPPORTED_LOCALE_CODES)

export const i18nTranslateInputSchema = z.object({
  scope: z.enum(I18N_TRANSLATE_SCOPE_LIST),
  sourceLocale: agentLocaleEnum,
  sourceText: z.string().trim().min(1, 'Source text cannot be empty'),
  targetLocales: z.array(agentLocaleEnum).min(1, 'Select at least one target language'),
}).superRefine((data, ctx) => {
  const config = I18N_TRANSLATE_SCOPES[data.scope]
  if (data.sourceText.length > config.maxLength) {
    ctx.addIssue({
      code: 'custom',
      path: ['sourceText'],
      message: `Source text must be ${config.maxLength} characters or less`,
    })
  }
  const uniqueTargets = [...new Set(data.targetLocales)]
  if (uniqueTargets.includes(data.sourceLocale)) {
    ctx.addIssue({
      code: 'custom',
      path: ['targetLocales'],
      message: 'Target languages cannot include the source language',
    })
  }
  if (!uniqueTargets.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['targetLocales'],
      message: 'Select at least one target language',
    })
  }
}).transform(data => ({
  ...data,
  targetLocales: [...new Set(data.targetLocales)] as AgentLocale[],
}))

export type I18nTranslateInput = z.infer<typeof i18nTranslateInputSchema>

export interface I18nTranslateResponse {
  translations: Partial<Record<AgentLocale, string>>
  failedLocales: AgentLocale[]
}
