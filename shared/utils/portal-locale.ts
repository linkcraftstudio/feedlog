import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  normalizeLocale,
  type LocaleCode,
} from '../constants/locales'
import type { ResolvedMultilingualConfig } from './multilingual'

export const PORTAL_LOCALE_COOKIE = 'feedlog_locale'

function normalizePath(path: string): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '') || '/'
}

export function stripPortalLocalePrefix(pathname: string): { prefix: LocaleCode | null; path: string } {
  const clean = pathname.split('?')[0]?.split('#')[0] ?? '/'
  const [, segment, ...rest] = clean.split('/')
  if (isSupportedLocale(segment)) {
    const joined = `/${rest.join('/')}`
    return { prefix: segment, path: normalizePath(joined) }
  }
  return { prefix: null, path: normalizePath(clean) }
}

export function isPortalLocalePath(path: string): boolean {
  const normalized = normalizePath(path)
  return normalized === '/' || /^\/(?:p|roadmap|help|changelog)(?:\/|$)/.test(normalized)
}

export function parseAcceptLanguage(header: string | null | undefined): LocaleCode[] {
  if (!header) return []
  const weighted: Array<{ locale: LocaleCode; q: number; index: number }> = []

  header.split(',').forEach((rawPart, index) => {
    const [tagPart, ...params] = rawPart.trim().split(';')
    const tag = tagPart?.trim()
    if (!tag) return

    let q = 1
    for (const param of params) {
      const [key, val] = param.trim().split('=')
      if (key?.toLowerCase() === 'q' && val !== undefined) {
        const parsed = Number(val)
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
          q = -1
          break
        }
        q = parsed
      }
    }
    if (q <= 0) return

    const locale = normalizeLocale(tag)
    if (locale) weighted.push({ locale, q, index })
  })

  weighted.sort((a, b) => b.q - a.q || a.index - b.index)

  const seen = new Set<LocaleCode>()
  const result: LocaleCode[] = []
  for (const item of weighted) {
    if (seen.has(item.locale)) continue
    seen.add(item.locale)
    result.push(item.locale)
  }
  return result
}

function toLocalePath(locale: LocaleCode, stripped: string): string {
  return locale === DEFAULT_LOCALE
    ? stripped
    : `/${locale}${stripped === '/' ? '' : stripped}`
}

export function resolvePortalLocaleRedirect(input: {
  pathname: string
  config: ResolvedMultilingualConfig
  cookieLocale?: string | null
  acceptLanguage?: string | null
}): string | null {
  const { prefix, path } = stripPortalLocalePrefix(input.pathname)
  if (!isPortalLocalePath(path)) return null

  // All 12 UI locales are enabled on public Portal routes.
  if (prefix !== null) return null

  if (path === '/') {
    const cookieNorm = normalizeLocale(input.cookieLocale)
    const chosen = cookieNorm
      ?? parseAcceptLanguage(input.acceptLanguage)[0]
      ?? input.config.defaultLocale

    if (chosen === DEFAULT_LOCALE) return null
    return toLocalePath(chosen, '/')
  }

  return null
}
