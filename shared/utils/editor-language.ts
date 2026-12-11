import { normalizeLocale, type LocaleCode } from '../constants/locales'

export function editorLanguage(
  selected: unknown,
  preferred: string | null | undefined,
  workspace: LocaleCode,
  enabled: readonly LocaleCode[],
  versions: readonly { locale: string; title: string; content: string }[],
): LocaleCode {
  const available = new Set<string>([...enabled, ...versions.map(version => version.locale)])
  const explicit = typeof selected === 'string' ? normalizeLocale(selected) : null
  if (explicit && available.has(explicit)) return explicit

  const filled = new Set(versions.filter(v => v.title.trim() || v.content.trim()).map(v => v.locale))
  const candidates = filled.size ? filled : available
  const personal = normalizeLocale(preferred)
  if (personal && candidates.has(personal)) return personal
  if (candidates.has(workspace)) return workspace
  return normalizeLocale(candidates.values().next().value) ?? workspace
}
