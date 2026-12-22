import { resolveMultilingual } from '../../../../shared/utils/multilingual'
import { resolveAgentPreferredLocale } from '../../../../shared/utils/message-locale'
import { listHelpCatalog, HELP_CATALOG_PROMPT_BUDGET } from '../help-catalog'
import type { Pool } from 'pg'
import type { Actor } from '../runtime'
import type { AgentPromptBoard, AgentPromptContext } from './system'
import { resolveGuestAccess } from '../../../../shared/utils/guest'
import { getEnabledSupportRules, type WidgetConfigRow } from '../../../../shared/utils/widget-settings'
import { isActorAdmin, type OrgListSession } from '../../../../shared/utils/notifications'
import { isGuestSession } from '../../../utils/guest'
import { readOrganizationSettingsPool } from '../../../utils/organization-settings'
import { AGENT_MAX_ENABLED_INSTRUCTIONS } from '../../../../shared/constants/agent-settings'

export async function agentProduct(pool: Pool, orgId: string) {
  const { rows: [organization] } = await pool.query<{ name: string }>('SELECT name FROM organization WHERE id=$1', [orgId])
  if (!organization) throw new Error('Organization not found')
  return {
    name: organization.name,
  }
}

export async function loadAgentPromptContext(pool: Pool, actor: Actor, customerLocale?: string | null, customerMessageTexts?: readonly string[]): Promise<AgentPromptContext> {
  const organization = await pool.query<{ metadata: string | null }>('SELECT metadata FROM organization WHERE id=$1', [actor.orgId])
  const metadata = organization.rows[0]?.metadata
  const multilingual = resolveMultilingual(metadata)
  const preferredLocale = customerMessageTexts?.length
    ? resolveAgentPreferredLocale({
        messageTexts: customerMessageTexts,
        uiLocale: customerLocale,
        defaultLocale: multilingual.defaultLocale,
        supportedLocales: multilingual.supportedLocales,
      })
    : (customerLocale || multilingual.defaultLocale)

  const [widget, orgSettings, boards, articles, websites] = await Promise.all([
    pool.query<WidgetConfigRow>(`SELECT enabled,support_email AS "supportEmail",disabled_builtins AS "disabledBuiltins",custom_rules AS "customRules",conversation_retention_days AS "conversationRetentionDays" FROM organization_widget WHERE org_id=$1`, [actor.orgId]),
    readOrganizationSettingsPool(pool, actor.orgId, ['agent.name', 'agent.custom_instructions']),
    pool.query<AgentPromptBoard>('SELECT id,name,description FROM board WHERE org_id=$1 ORDER BY position,id', [actor.orgId]),
    listHelpCatalog(pool, actor.orgId, { budget: HELP_CATALOG_PROMPT_BUDGET, preferredLocale, defaultLocale: multilingual.defaultLocale }),
    pool.query<{ available: boolean; primary_url: string | null }>(`SELECT
      EXISTS(SELECT 1 FROM ai_training_web_page d JOIN ai_training_website s ON s.id=d.website_id AND s.org_id=d.org_id WHERE d.org_id=$1 AND d.indexed_at IS NOT NULL AND s.ai_enabled) AS available,
      (SELECT s.url FROM ai_training_website s WHERE s.org_id=$1 AND s.ai_enabled AND EXISTS(SELECT 1 FROM ai_training_web_page d WHERE d.website_id=s.id AND d.org_id=s.org_id AND d.indexed_at IS NOT NULL) ORDER BY s.created_at, s.id LIMIT 1) AS primary_url`, [actor.orgId]),
  ])
  const guest = resolveGuestAccess(metadata)
  const anonymous = isGuestSession(actor.session)
  const settings = widget.rows[0]
  const product = await agentProduct(pool, actor.orgId)
  const rawAgentNames = orgSettings['agent.name']
  const allowedLocaleSet = new Set<string>(multilingual.supportedLocales)
  const filteredAgentNames = Object.fromEntries(
    Object.entries(rawAgentNames).filter(([locale]) => allowedLocaleSet.has(locale)),
  )
  const agentNames = Object.keys(filteredAgentNames).length ? filteredAgentNames : rawAgentNames
  const customInstructions = orgSettings['agent.custom_instructions']
    .filter(item => item.enabled && item.content.trim())
    .slice(0, AGENT_MAX_ENABLED_INSTRUCTIONS)
    .map(item => item.content.trim())
  const primaryWebsiteUrl = websites.rows[0]?.primary_url
  let productWebsite: string | undefined
  if (primaryWebsiteUrl) {
    try {
      productWebsite = new URL(primaryWebsiteUrl).origin
    }
    catch {
      productWebsite = undefined
    }
  }
  return {
    productName: product.name,
    preferredLocale,
    defaultLocale: multilingual.defaultLocale,
    productWebsite,
    agentNames: Object.keys(agentNames).length ? agentNames : undefined,
    customInstructions: customInstructions.length ? customInstructions : undefined,
    boards: boards.rows,
    supportEmail: settings?.supportEmail,
    supportRules: getEnabledSupportRules(settings),
    knowledgeEnabled: articles.total > 0 || websites.rows[0]?.available === true,
    websiteSourcesAvailable: websites.rows[0]?.available === true,
    articles: articles.articles,
    articleCatalog: { total: articles.total, complete: articles.complete, nextOffset: articles.nextOffset },
    feedback: {
      create: (!anonymous || guest.allowPost) && boards.rows.length > 0,
      vote: !anonymous || guest.allowVote,
      subscribe: !isActorAdmin(actor.session as OrgListSession, actor.orgId),
      commentScope: !anonymous || guest.allowComment ? 'all' : 'own',
    },
  }
}
