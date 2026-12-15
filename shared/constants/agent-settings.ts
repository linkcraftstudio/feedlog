import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALE_CODES,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  normalizeLocale,
  type LocaleCode,
} from './locales'

export interface AgentLocaleOption {
  code: LocaleCode
  label: string
  nativeLabel: string
  shortBadge: string
}

export const AGENT_DEFAULT_LOCALE = DEFAULT_LOCALE

export const AGENT_SUPPORTED_LOCALES = SUPPORTED_LOCALES.map(locale => ({
  code: locale.code,
  label: locale.englishName,
  nativeLabel: locale.name,
  shortBadge: locale.shortBadge,
})) as readonly AgentLocaleOption[]

export type AgentLocale = LocaleCode

export const AGENT_SUPPORTED_LOCALE_CODES = SUPPORTED_LOCALE_CODES

export type LocalizedTextMap = Partial<Record<AgentLocale, string>>

export interface AgentCustomInstruction {
  id: string
  content: string
  enabled: boolean
}

export const AGENT_NAME_MAX_LENGTH = 40
export const AGENT_WELCOME_MESSAGE_MAX_LENGTH = 300
export const AGENT_INSTRUCTION_MAX_LENGTH = 400
export const AGENT_MAX_ENABLED_INSTRUCTIONS = 10

export const ORGANIZATION_SETTING_KEYS = [
  'agent.name',
  'agent.welcome_message',
  'agent.custom_instructions',
] as const

export type OrganizationSettingKey = typeof ORGANIZATION_SETTING_KEYS[number]

export interface OrganizationSettingValueMap {
  'agent.name': LocalizedTextMap
  'agent.welcome_message': LocalizedTextMap
  'agent.custom_instructions': AgentCustomInstruction[]
}

export const ORGANIZATION_SETTING_DEFAULTS: OrganizationSettingValueMap = {
  'agent.name': {},
  'agent.welcome_message': {},
  'agent.custom_instructions': [],
}

export function isAgentLocale(value: string): value is AgentLocale {
  return isSupportedLocale(value)
}

export function normalizeAgentLocale(candidate: string | null | undefined): AgentLocale | null {
  return normalizeLocale(candidate)
}

export interface AgentIdentityLocaleOptions {
  defaultLocale?: LocaleCode
  supportedLocales?: readonly LocaleCode[]
}

/**
 * Resolve a localized map against raw visitor locale preferences independently
 * of the widget UI's own i18n locale set, respecting optional workspace
 * multilingual restrictions (`supportedLocales` and `defaultLocale`).
 */
export function resolveLocalizedText(
  map: LocalizedTextMap | null | undefined,
  input: string,
  languages: readonly string[] = [],
  options?: AgentIdentityLocaleOptions,
): { locale: AgentLocale; text: string } | null {
  if (!map) return null
  const allowed = options?.supportedLocales?.length ? new Set(options.supportedLocales) : null
  const defaultLocale = options?.defaultLocale ?? AGENT_DEFAULT_LOCALE
  const candidates = input === 'auto' ? languages : [input]
  for (const candidate of candidates) {
    const code = normalizeAgentLocale(candidate)
    if (!code) continue
    if (allowed && !allowed.has(code)) continue
    const value = map[code]?.trim()
    if (value) return { locale: code, text: value }
  }
  const fallback = map[defaultLocale]?.trim()
  if (fallback) return { locale: defaultLocale, text: fallback }
  if (defaultLocale !== AGENT_DEFAULT_LOCALE && (!allowed || allowed.has(AGENT_DEFAULT_LOCALE))) {
    const enFallback = map[AGENT_DEFAULT_LOCALE]?.trim()
    if (enFallback) return { locale: AGENT_DEFAULT_LOCALE, text: enFallback }
  }
  return null
}

/**
 * Resolve a localized Agent name and welcome message pair. The `{name}`
 * placeholder in the welcome message prefers the matched welcome locale's
 * Agent name, then the visitor's matched Agent name, then default Agent name,
 * and finally the provided fallback name.
 */
export function resolveAgentIdentity(
  agent: { name?: LocalizedTextMap; welcomeMessage?: LocalizedTextMap } | null | undefined,
  input: string,
  languages: readonly string[],
  fallbackName: string,
  options?: AgentIdentityLocaleOptions,
): { name: string | null; welcomeMessage: string | null } {
  const matchedName = resolveLocalizedText(agent?.name, input, languages, options)
  const matchedWelcome = resolveLocalizedText(agent?.welcomeMessage, input, languages, options)
  const placeholderName = (matchedWelcome ? agent?.name?.[matchedWelcome.locale]?.trim() : undefined)
    || matchedName?.text
    || fallbackName
  return {
    name: matchedName?.text ?? null,
    welcomeMessage: matchedWelcome ? matchedWelcome.text.replaceAll('{name}', placeholderName) : null,
  }
}

export function sanitizeLocalizedTextMap(
  input: Record<string, string> | null | undefined,
  maxLength: number,
): LocalizedTextMap {
  const clean: LocalizedTextMap = {}
  if (!input || typeof input !== 'object') return clean
  for (const [key, raw] of Object.entries(input)) {
    if (!isAgentLocale(key) || typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    clean[key] = trimmed.slice(0, maxLength)
  }
  return clean
}
