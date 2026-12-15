import { CHAT_IMAGE_UPLOAD_BYTES } from '#layers/feedlog/shared/agent/images'
import { eq } from 'drizzle-orm'
import { organizationWidget } from '#layers/feedlog/server/db/schemas'
import { pickBrandForegroundHex, resolveBranding } from '#layers/feedlog/shared/utils/branding'
import { resolveGuestAccess } from '#layers/feedlog/shared/utils/guest'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'
import type { LocaleCode } from '#layers/feedlog/shared/constants/locales'
import type { LocalizedTextMap } from '#layers/feedlog/shared/constants/agent-settings'
import {
  WIDGET_LAUNCHER_CONFIG_DEFAULT,
  type WidgetLauncherConfig,
} from '#layers/feedlog/shared/constants/widget-launcher'

// GET /api/widget/config — anonymous bootstrap for the widget SDK.
export default defineEventHandler(async (event): Promise<{
  imageMaxBytes: number
  enabled: boolean
  allowGuest: boolean
  org: { name: string; logo: string | null }
  branding: { primary: string; primaryForeground: string }
  multilingual: { defaultLocale: LocaleCode; supportedLocales: LocaleCode[] }
  launcher: WidgetLauncherConfig
  agent: { name: LocalizedTextMap; welcomeMessage: LocalizedTextMap }
}> => {
  const slug = event.context.orgSlug
  const info = slug ? await getOrgInfo(slug) : null

  // Branding rides the org cache, but `enabled` is read fresh from its own
  // table: it is the kill switch, and a 30-minute stale read would keep a
  // broken widget live on every customer site.
  let enabled = false
  let launcher = { ...WIDGET_LAUNCHER_CONFIG_DEFAULT }
  let agentName: LocalizedTextMap = {}
  let welcomeMessage: LocalizedTextMap = {}
  if (info) {
    const [[row], agentSettings] = await Promise.all([
      useDB()
        .select({
          enabled: organizationWidget.enabled,
          launcherConfig: organizationWidget.launcherConfig,
        })
        .from(organizationWidget)
        .where(eq(organizationWidget.orgId, info.id))
        .limit(1),
      getOrganizationSettings(info.id, ['agent.name', 'agent.welcome_message']),
    ])
    // No row = never configured = defaults, which enable the widget.
    enabled = row?.enabled ?? true
    launcher = { ...launcher, ...row?.launcherConfig }
    agentName = agentSettings['agent.name']
    welcomeMessage = agentSettings['agent.welcome_message']
  }

  const branding = resolveBranding(info?.metadata)
  const multilingual = resolveMultilingual(info?.metadata)

  // Not cached. Every field here is a switch an admin flips expecting it to take
  // effect: `enabled` kills the widget, `allowGuest` decides whether the frame
  // offers a composer at all. A stale read hands a visitor a composer they can no
  // longer post through, and the refusal reaches them as a generic send failure.
  //
  // It buys back less than it looks: the SDK's read and the frame's read land in
  // different browser cache partitions (keyed by top-frame site *and* frame site),
  // so they never shared an entry — a cold visitor always cost two origin hits,
  // cached or not. Only repeat page loads inside the window were saved.
  setResponseHeader(event, 'Cache-Control', 'no-store')

  // Both colors are final values — the SDK does no color math, so a light brand
  // must arrive with a dark foreground already picked.
  return {
    imageMaxBytes: CHAT_IMAGE_UPLOAD_BYTES,
    enabled,
    // Everything a visitor can do in the widget ends in a post, so guest posting
    // decides whether the frame shows the composer or a sign-in wall.
    allowGuest: resolveGuestAccess(info?.metadata).allowPost,
    // The frame wears the customer's name and mark, for the same reason it takes
    // their brand colour from here.
    org: { name: info?.name ?? '', logo: info?.logo || null },
    branding: {
      primary: branding.primaryColor,
      primaryForeground: pickBrandForegroundHex(branding.primaryColor),
    },
    multilingual: {
      defaultLocale: multilingual.defaultLocale,
      supportedLocales: multilingual.supportedLocales,
    },
    launcher,
    agent: {
      name: agentName,
      welcomeMessage,
    },
  }
})
