import { eq } from 'drizzle-orm'
import { getRequestURL } from 'h3'
import { uuidv7 } from 'uuidv7'
import { organization, organizationWidget } from '#layers/feedlog/server/db/schemas'
import {
  ORGANIZATION_SETTING_KEYS,
  type AgentCustomInstruction,
  type OrganizationSettingValueMap,
} from '#layers/feedlog/shared/constants/agent-settings'
import type { LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'
import {
  checkEnabledInstructionCap,
  checkEnabledRuleCap,
  updateWidgetSettingsSchema,
} from '#layers/feedlog/shared/schemas/widget'
import { resolveWidgetSettings } from '#layers/feedlog/shared/utils/widget-settings'
import type { ResolvedWidgetSettings } from '#layers/feedlog/shared/utils/widget-settings'

// PATCH /api/admin/widget — update widget settings (feedlog:moderate).
export default defineEventHandler(async (event): Promise<ResolvedWidgetSettings & { baseUrl: string; multilingual: { defaultLocale: LocaleCode; supportedLocales: LocaleCode[] } }> => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })

  // safeParse, not readValidatedBody: the latter lets the raw ZodError through,
  // and h3 serialises its whole issue list — regex and all — into the message
  // the admin ends up reading in a toast.
  const parsed = updateWidgetSettingsSchema.safeParse(await readBody(event).catch(() => null))
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      message: parsed.error.issues[0]?.message || 'Invalid widget settings',
    })
  }
  const body = parsed.data

  const {
    customRules,
    supportEmail,
    agentName,
    welcomeMessage,
    customInstructions,
    ...fields
  } = body

  if (customInstructions !== undefined) {
    const capError = checkEnabledInstructionCap(customInstructions)
    if (capError) {
      throw createError({ statusCode: 400, message: capError })
    }
  }

  const patch: Partial<typeof organizationWidget.$inferInsert> = { ...fields }
  if (supportEmail !== undefined) patch.supportEmail = supportEmail || null
  if (customRules) {
    patch.customRules = customRules.map(rule => ({
      ...rule,
      id: rule.id || `c_${uuidv7()}`,
    }))
  }

  const settingEntries: Partial<OrganizationSettingValueMap> = {}
  if (agentName !== undefined) settingEntries['agent.name'] = agentName
  if (welcomeMessage !== undefined) settingEntries['agent.welcome_message'] = welcomeMessage
  if (customInstructions !== undefined) {
    settingEntries['agent.custom_instructions'] = customInstructions.map((item): AgentCustomInstruction => ({
      id: item.id || `ins_${uuidv7()}`,
      content: item.content,
      enabled: item.enabled,
    }))
  }

  const hasWidgetPatch = Object.keys(patch).length > 0
  const hasSettingPatch = Object.keys(settingEntries).length > 0

  const saved = await useDB().transaction(async (tx) => {
    let widgetRow: typeof organizationWidget.$inferSelect | null = null
    if (hasWidgetPatch) {
      // Create before locking so concurrent first saves share the same row.
      await tx.insert(organizationWidget).values({ orgId }).onConflictDoNothing()
      const [existing] = await tx.select().from(organizationWidget)
        .where(eq(organizationWidget.orgId, orgId)).for('update')

      // Rule limits span two fields; validate against the locked current values.
      const capError = checkEnabledRuleCap(
        body.disabledBuiltins ?? existing!.disabledBuiltins,
        patch.customRules ?? existing!.customRules,
      )
      if (capError) {
        throw createError({ statusCode: 400, message: capError })
      }

      // Each settings section owns its fields, so another section cannot be
      // overwritten by values read before its save completed.
      const [updated] = await tx.update(organizationWidget).set(patch)
        .where(eq(organizationWidget.orgId, orgId)).returning()
      widgetRow = updated!
    }
    else {
      const [existing] = await tx.select().from(organizationWidget)
        .where(eq(organizationWidget.orgId, orgId)).limit(1)
      widgetRow = existing ?? null
    }

    if (hasSettingPatch) {
      await upsertOrganizationSettings(tx, orgId, settingEntries)
    }

    return widgetRow
  })

  const [[orgRow], orgSettings] = await Promise.all([
    useDB()
      .select({ metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1),
    getOrganizationSettings(orgId, ORGANIZATION_SETTING_KEYS),
  ])
  const multilingual = resolveMultilingual(orgRow?.metadata)

  return {
    ...resolveWidgetSettings(saved, {
      agentName: orgSettings['agent.name'],
      welcomeMessage: orgSettings['agent.welcome_message'],
      customInstructions: orgSettings['agent.custom_instructions'],
    }),
    multilingual: {
      defaultLocale: multilingual.defaultLocale,
      supportedLocales: multilingual.supportedLocales,
    },
    baseUrl: getRequestURL(event).origin,
  }
})
