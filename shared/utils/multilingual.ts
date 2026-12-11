import { z } from 'zod/v4'
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALE_CODES,
  isSupportedLocale,
  normalizeLocale,
  type LocaleCode,
} from '../constants/locales'
import { parseOrgMetadata, type OrgMetadataInput, type ResolvedBranding } from './branding'

export const localizedWelcomeSchema = z.object({
  welcomeTitle: z.string().max(160).optional(),
  welcomeDescription: z.string().max(10000).optional(),
})

export const multilingualConfigSchema = z.object({
  defaultLocale: z.enum(SUPPORTED_LOCALE_CODES).optional(),
  supportedLocales: z.array(z.enum(SUPPORTED_LOCALE_CODES)).min(1).max(SUPPORTED_LOCALE_CODES.length).optional(),
  glossary: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  portalI18n: z.record(z.string(), localizedWelcomeSchema).optional(),
})

export type LocalizedWelcome = z.infer<typeof localizedWelcomeSchema>
export type MultilingualConfigInput = z.infer<typeof multilingualConfigSchema>

export interface ResolvedMultilingualConfig {
  defaultLocale: LocaleCode
  supportedLocales: LocaleCode[]
  glossary: string[]
  portalI18n: Partial<Record<LocaleCode, LocalizedWelcome>>
}

const DEFAULT_SUPPORTED_LOCALES: LocaleCode[] = ['en', 'zh']

function dedupeGlossary(terms: readonly string[] | undefined): string[] {
  if (!terms?.length) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of terms) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

export function resolveBrandGlossary(
  orgName?: string | null,
  extraGlossary?: readonly string[],
): string[] {
  const trimmed = orgName?.trim()
  const brandTerms = trimmed && trimmed.toLowerCase() !== 'default' ? [trimmed] : []
  return dedupeGlossary([...brandTerms, ...(extraGlossary ?? [])])
}

function sanitizePortalI18n(raw: Record<string, LocalizedWelcome> | undefined): Partial<Record<LocaleCode, LocalizedWelcome>> {
  if (!raw) return {}
  const out: Partial<Record<LocaleCode, LocalizedWelcome>> = {}
  for (const [key, value] of Object.entries(raw)) {
    const code = normalizeLocale(key)
    if (!code) continue
    const parsed = localizedWelcomeSchema.safeParse(value)
    if (!parsed.success) continue
    const title = parsed.data.welcomeTitle?.trim()
    const description = parsed.data.welcomeDescription?.trim()
    if (title || description) {
      out[code] = {
        ...(title ? { welcomeTitle: title } : {}),
        ...(description ? { welcomeDescription: description } : {}),
      }
    }
  }
  return out
}

export function parseMultilingual(metadata: OrgMetadataInput): MultilingualConfigInput {
  const root = parseOrgMetadata(metadata)
  const raw = root.multilingual
  const parsed = multilingualConfigSchema.safeParse(raw)
  const data = parsed.success ? parsed.data : {}

  // Also read optional `portal.i18n` mirror when present.
  const portalNode = root.portal
  if (!data.portalI18n && portalNode && typeof portalNode === 'object' && !Array.isArray(portalNode)) {
    const portalI18nRaw = (portalNode as Record<string, unknown>).i18n
    const parsedPortalI18n = z.record(z.string(), localizedWelcomeSchema).safeParse(portalI18nRaw)
    if (parsedPortalI18n.success) {
      data.portalI18n = parsedPortalI18n.data
    }
  }

  return data
}

export function resolveMultilingual(metadata: OrgMetadataInput): ResolvedMultilingualConfig {
  const parsed = parseMultilingual(metadata)
  const defaultLocale: LocaleCode = parsed.defaultLocale && isSupportedLocale(parsed.defaultLocale)
    ? parsed.defaultLocale
    : DEFAULT_LOCALE

  const baseSupported = parsed.supportedLocales?.length
    ? parsed.supportedLocales.filter(isSupportedLocale)
    : DEFAULT_SUPPORTED_LOCALES

  // Default locale must always remain enabled in supportedLocales.
  const supportedSet = new Set<LocaleCode>([defaultLocale, ...baseSupported])
  return {
    defaultLocale,
    supportedLocales: [...supportedSet],
    glossary: dedupeGlossary(parsed.glossary),
    portalI18n: sanitizePortalI18n(parsed.portalI18n),
  }
}

export function mergeMultilingualMetadata(
  metadata: OrgMetadataInput,
  update: MultilingualConfigInput,
): Record<string, unknown> {
  const current = parseOrgMetadata(metadata)
  const existing = resolveMultilingual(current)
  const parsedUpdate = multilingualConfigSchema.parse(update)

  const defaultLocale = parsedUpdate.defaultLocale ?? existing.defaultLocale
  const candidateSupported = parsedUpdate.supportedLocales ?? existing.supportedLocales
  const supportedLocales = [...new Set<LocaleCode>([defaultLocale, ...candidateSupported])]
  const glossary = parsedUpdate.glossary !== undefined ? dedupeGlossary(parsedUpdate.glossary) : existing.glossary
  const portalI18n = parsedUpdate.portalI18n !== undefined
    ? sanitizePortalI18n(parsedUpdate.portalI18n)
    : existing.portalI18n

  const existingPortal = current.portal && typeof current.portal === 'object' && !Array.isArray(current.portal)
    ? current.portal as Record<string, unknown>
    : {}

  return {
    ...current,
    multilingual: {
      defaultLocale,
      supportedLocales,
      glossary,
      portalI18n,
    },
    portal: {
      ...existingPortal,
      i18n: portalI18n,
    },
  }
}

export function resolvePortalLocale(config: ResolvedMultilingualConfig, requested?: string | null): LocaleCode {
  const code = normalizeLocale(requested)
  return code && config.supportedLocales.includes(code) ? code : config.defaultLocale
}

export function resolveLocalizedWelcome(
  branding: ResolvedBranding,
  multilingual: ResolvedMultilingualConfig,
  locale: string | null | undefined,
): { welcomeTitle: string; welcomeDescription: string } {
  const normalized = normalizeLocale(locale) ?? multilingual.defaultLocale
  const localized = multilingual.portalI18n[normalized]
  const fallback = multilingual.portalI18n[multilingual.defaultLocale]

  return {
    welcomeTitle: localized?.welcomeTitle?.trim()
      || fallback?.welcomeTitle?.trim()
      || branding.welcomeTitle,
    welcomeDescription: localized?.welcomeDescription?.trim()
      || fallback?.welcomeDescription?.trim()
      || branding.welcomeDescription,
  }
}
