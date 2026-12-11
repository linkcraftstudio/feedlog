import { DEFAULT_LOCALE, normalizeLocale, type LocaleCode } from '../constants/locales'

export type WidgetLanguage = LocaleCode

export interface ResolveWidgetLocaleOptions {
  supportedLocales?: readonly LocaleCode[]
  defaultLocale?: LocaleCode
}

export function resolveWidgetLocale(
  input: string,
  languages: readonly string[],
  options?: ResolveWidgetLocaleOptions,
): LocaleCode {
  const allowed = options?.supportedLocales?.length ? new Set(options.supportedLocales) : null
  const fallback = options?.defaultLocale ?? DEFAULT_LOCALE

  for (const candidate of input === 'auto' ? languages : [input]) {
    const resolved = normalizeLocale(candidate)
    if (resolved && (!allowed || allowed.has(resolved))) {
      return resolved
    }
  }
  return fallback
}

export function widgetLocaleRequest(query: unknown, path: string): string {
  if (typeof query === 'string' && query.length > 0 && query.length <= 100) return query
  const match = /^\/([^/]+)\//.exec(path)
  if (match?.[1]) {
    const fromPath = normalizeLocale(match[1])
    if (fromPath) return fromPath
  }
  return 'auto'
}
