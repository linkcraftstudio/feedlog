import type { H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { normalizeLocale, type LocaleCode } from '../../shared/constants/locales'
import { PORTAL_LOCALE_COOKIE } from '../../shared/utils/portal-locale'

function readHeader(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
  name: string,
): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)
  }
  const lower = name.toLowerCase()
  const record = headers as Record<string, string | string[] | undefined>
  const val = record[lower] ?? record[name]
  if (Array.isArray(val)) return val[0] ?? null
  return val ?? null
}

function parseCookieLocale(cookieHeader: string | null): LocaleCode | null {
  if (!cookieHeader) return null
  let legacyMatch: LocaleCode | null = null
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    if (key !== PORTAL_LOCALE_COOKIE && key !== 'i18n_redirected') continue
    const raw = decodeURIComponent(part.slice(idx + 1).trim())
    const matched = normalizeLocale(raw)
    if (!matched) continue
    if (key === PORTAL_LOCALE_COOKIE) return matched
    legacyMatch ??= matched
  }
  return legacyMatch
}

export function resolveLocaleFromHeaders(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
): LocaleCode | null {
  const explicit = normalizeLocale(readHeader(headers, 'x-feedlog-locale'))
  if (explicit) return explicit
  const cookieLocale = parseCookieLocale(readHeader(headers, 'cookie'))
  if (cookieLocale) return cookieLocale
  const acceptLang = readHeader(headers, 'accept-language')
  if (acceptLang) {
    const candidates = acceptLang
      .split(',')
      .map(part => part.split(';')[0]?.trim() ?? '')
      .filter(Boolean)
    for (const candidate of candidates) {
      const matched = normalizeLocale(candidate)
      if (matched) return matched
    }
  }
  return null
}

export function resolveRequestLocale(event: H3Event): LocaleCode | null {
  return resolveLocaleFromHeaders(getHeaders(event))
}

export async function syncUserLocale(userId: string | null | undefined, locale: string | null | undefined): Promise<void> {
  const normalized = normalizeLocale(locale)
  if (!userId || !normalized) return
  try {
    const [{ useDB }, { user }] = await Promise.all([import('./db'), import('../db/schemas')])
    await useDB()
      .update(user)
      .set({ locale: normalized })
      .where(sql`${user.id} = ${userId} AND ${user.locale} IS DISTINCT FROM ${normalized}`)
  } catch {
    // Locale sync is best-effort background telemetry; never fail the primary request.
  }
}
