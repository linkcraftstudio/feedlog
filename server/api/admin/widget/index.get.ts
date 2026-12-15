import { eq } from 'drizzle-orm'
import { getRequestURL } from 'h3'
import { organization, organizationWidget } from '#layers/feedlog/server/db/schemas'
import { ORGANIZATION_SETTING_KEYS } from '#layers/feedlog/shared/constants/agent-settings'
import type { LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'
import { resolveWidgetSettings } from '#layers/feedlog/shared/utils/widget-settings'
import type { ResolvedWidgetSettings } from '#layers/feedlog/shared/utils/widget-settings'

// GET /api/admin/widget — widget settings for the admin page (feedlog:moderate).
export default defineEventHandler(async (event): Promise<ResolvedWidgetSettings & { baseUrl: string; multilingual: { defaultLocale: LocaleCode; supportedLocales: LocaleCode[] } }> => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })

  const [[row], [orgRow], orgSettings] = await Promise.all([
    useDB()
      .select({
        enabled: organizationWidget.enabled,
        supportEmail: organizationWidget.supportEmail,
        disabledBuiltins: organizationWidget.disabledBuiltins,
        customRules: organizationWidget.customRules,
        conversationRetentionDays: organizationWidget.conversationRetentionDays,
        launcherConfig: organizationWidget.launcherConfig,
      })
      .from(organizationWidget)
      .where(eq(organizationWidget.orgId, orgId))
      .limit(1),
    useDB()
      .select({ metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1),
    getOrganizationSettings(orgId, ORGANIZATION_SETTING_KEYS),
  ])

  const multilingual = resolveMultilingual(orgRow?.metadata)

  return {
    // Resolves built-in rules from code and fills defaults when no row exists.
    ...resolveWidgetSettings(row ?? null, {
      agentName: orgSettings['agent.name'],
      welcomeMessage: orgSettings['agent.welcome_message'],
      customInstructions: orgSettings['agent.custom_instructions'],
    }),
    multilingual: {
      defaultLocale: multilingual.defaultLocale,
      supportedLocales: multilingual.supportedLocales,
    },
    // Derived from the host serving this dashboard, so the integrator always
    // copies a working value.
    baseUrl: getRequestURL(event).origin,
  }
})
