import { eq } from 'drizzle-orm'
import type { H3Event } from 'h3'
import { organization } from '#layers/feedlog/server/db/schemas'
import { isBotUserAgent, isTranslationConfigured } from '#layers/feedlog/server/lib/translation'
import { normalizeLanguageCode, normalizeLocale, SUPPORTED_LOCALE_CODES } from '#layers/feedlog/shared/constants/locales'
import { resolveBrandGlossary, resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ReadTranslationOptions {
  allowTranslate: boolean
  glossary: string[]
}

export function parseTranslateFlag(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === '1' || raw === 1
}

export function parseUuidIdsParam(raw: unknown, max = 20): string[] {
  const parts: string[] = []
  const append = (item: unknown) => {
    if (typeof item !== 'string') return
    for (const token of item.split(',')) {
      const trimmed = token.trim()
      if (UUID_REGEX.test(trimmed)) parts.push(trimmed)
    }
  }
  if (Array.isArray(raw)) raw.forEach(append)
  else append(raw)
  return [...new Set(parts)].slice(0, max)
}

export async function loadOrgTranslationMeta(orgId: string) {
  const db = useDB()
  const [org] = await db
    .select({ name: organization.name, metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1)
  const multilingual = resolveMultilingual(org?.metadata)
  return {
    db,
    multilingual,
    glossary: resolveBrandGlossary(org?.name, multilingual.glossary),
  }
}

export async function resolveReadTranslationContext(
  event: H3Event,
  orgId: string,
  targetLocaleInput: string | undefined,
  opts: { public: boolean; isMember?: boolean },
): Promise<ReadTranslationOptions> {
  const query = getQuery(event)
  if (!parseTranslateFlag(query.translate) || !targetLocaleInput) {
    return { allowTranslate: false, glossary: [] }
  }

  setResponseHeader(event, 'Cache-Control', 'private, no-store')

  const targetLocale = opts.public
    ? (SUPPORTED_LOCALE_CODES.includes(targetLocaleInput as typeof SUPPORTED_LOCALE_CODES[number])
        ? normalizeLocale(targetLocaleInput)
        : normalizeLocale(targetLocaleInput))
    : normalizeLanguageCode(targetLocaleInput)
  if (!targetLocale) {
    return { allowTranslate: false, glossary: [] }
  }

  if (!isTranslationConfigured()) {
    return { allowTranslate: false, glossary: [] }
  }

  if (opts.public && isBotUserAgent(getHeader(event, 'user-agent'))) {
    return { allowTranslate: false, glossary: [] }
  }

  const { glossary } = await loadOrgTranslationMeta(orgId)

  if (opts.public) {
    const ip = getRequestIP(event, { xForwardedFor: true }) || 'unknown'
    const [ipAllowed, orgAllowed] = await Promise.all([
      checkRateLimit(`translation-read-ip:${ip}`, { limit: 40, windowSeconds: 60 }),
      checkRateLimit(`translation-read-org:${orgId}`, { limit: 200, windowSeconds: 60 }),
    ])
    if (!ipAllowed || !orgAllowed) {
      return { allowTranslate: false, glossary: [] }
    }
  }

  return { allowTranslate: true, glossary }
}
