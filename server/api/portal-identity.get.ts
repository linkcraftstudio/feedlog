import { DEFAULT_ORG_NAME, DEFAULT_ORG_SLUG } from '#layers/feedlog/shared/constants/default-org'
import { computeTranslationHash, portalWelcomeEntityId, readCachedTranslations, translateWithCache } from '#layers/feedlog/server/lib/translation'
import { resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'
import { normalizeLocale } from '#layers/feedlog/shared/constants/locales'
import type { ResolvedBranding } from '#layers/feedlog/shared/utils/branding'
import { resolveBranding } from '#layers/feedlog/shared/utils/branding'
import type { ResolvedGuestAccess } from '#layers/feedlog/shared/utils/guest'
import { resolveGuestAccess } from '#layers/feedlog/shared/utils/guest'
import type { ResolvedPortalModules } from '#layers/feedlog/shared/utils/portal-modules'
import { resolvePortalModules } from '#layers/feedlog/shared/utils/portal-modules'
import type { ResolvedMultilingualConfig } from '#layers/feedlog/shared/utils/multilingual'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'

function resolveLogoUrl(logo: string | null | undefined): string | null {
  if (!logo) return null
  if (logo.startsWith('http') || logo.startsWith('/')) return logo
  return `/api/files/${logo}`
}

export interface PortalWelcomeTranslation {
  locale: string
  sourceLocale: string | null
  welcomeTitle?: string
  welcomeDescription?: string
}

// Public portal identity for share-card meta and first-paint branding.
// The unconfigured default org maps to the FeedLog brand; usePageOg turns the
// two cases into the personalized vs generic copy variants.
export default defineEventHandler(async (event): Promise<{
  name: string
  logo: string | null
  isDefault: boolean
  branding: ResolvedBranding
  guest: ResolvedGuestAccess
  modules: ResolvedPortalModules
  multilingual: ResolvedMultilingualConfig
  welcomeTranslation?: PortalWelcomeTranslation | null
}> => {
  const slug = event.context.orgSlug ?? DEFAULT_ORG_SLUG
  const info = await getOrgInfo(slug)
  const rawName = info?.name ?? DEFAULT_ORG_NAME
  const isDefault = rawName === DEFAULT_ORG_NAME
  const branding = resolveBranding(info?.metadata)
  const multilingual = resolveMultilingual(info?.metadata)

  const query = getQuery(event)
  const localeParam = typeof query.locale === 'string' ? query.locale : undefined
  const targetLocale = normalizeLocale(localeParam)
  let welcomeTranslation: PortalWelcomeTranslation | null | undefined

  if (
    targetLocale
    && info?.id
    && targetLocale !== multilingual.defaultLocale
    && !multilingual.portalI18n[targetLocale]?.welcomeTitle
    && (branding.welcomeTitle.trim() || branding.welcomeDescription.trim())
  ) {
    const db = useDB()
    const entityId = portalWelcomeEntityId(info.id)
    const sourceHash = computeTranslationHash({
      title: branding.welcomeTitle,
      content: branding.welcomeDescription,
    })
    const translate = await resolveReadTranslationContext(event, info.id, targetLocale, { public: true })
    const fields: Record<string, string> = {}
    if (branding.welcomeTitle.trim()) fields.title = branding.welcomeTitle
    if (branding.welcomeDescription.trim()) fields.content = branding.welcomeDescription

    const translatedMap = translate.allowTranslate
      ? await translateWithCache({
          db,
          orgId: info.id,
          entityType: 'portal_welcome',
          targetLocale,
          glossary: translate.glossary,
          context: 'Portal welcome banner',
          items: [{ id: entityId, sourceHash, fields }],
        }).catch(() => new Map())
      : await readCachedTranslations(db, 'portal_welcome', [entityId], targetLocale, new Map([[entityId, sourceHash]])).catch(() => new Map())

    const hit = translatedMap.get(entityId)
    if (hit) {
      welcomeTranslation = {
        locale: targetLocale,
        sourceLocale: hit.sourceLocale,
        welcomeTitle: hit.payload.title,
        welcomeDescription: hit.payload.content,
      }
    }
  }

  return {
    name: isDefault ? 'FeedLog' : rawName,
    logo: resolveLogoUrl(info?.logo),
    isDefault,
    branding,
    // Rides along so the portal knows, on first paint, whether a write should
    // mint a guest identity or open the sign-in modal.
    guest: resolveGuestAccess(info?.metadata),
    modules: resolvePortalModules(info?.metadata),
    multilingual,
    ...(welcomeTranslation !== undefined ? { welcomeTranslation } : {}),
  }
})
