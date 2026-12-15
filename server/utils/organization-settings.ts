import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { organizationSetting } from '../db/schemas'
import {
  AGENT_NAME_MAX_LENGTH,
  AGENT_WELCOME_MESSAGE_MAX_LENGTH,
  ORGANIZATION_SETTING_DEFAULTS,
  ORGANIZATION_SETTING_KEYS,
  sanitizeLocalizedTextMap,
  type AgentCustomInstruction,
  type OrganizationSettingKey,
  type OrganizationSettingValueMap,
} from '../../shared/constants/agent-settings'

const ALLOWED_SETTING_KEYS = new Set<string>(ORGANIZATION_SETTING_KEYS)

function assertAllowedKey(key: string): asserts key is OrganizationSettingKey {
  if (!ALLOWED_SETTING_KEYS.has(key)) {
    throw new Error(`Disallowed organization setting key: ${key}`)
  }
}

function normalizeSettingValue<K extends OrganizationSettingKey>(
  key: K,
  raw: unknown,
): OrganizationSettingValueMap[K] {
  if (key === 'agent.name') {
    return sanitizeLocalizedTextMap(raw as Record<string, string>, AGENT_NAME_MAX_LENGTH) as OrganizationSettingValueMap[K]
  }
  if (key === 'agent.welcome_message') {
    return sanitizeLocalizedTextMap(raw as Record<string, string>, AGENT_WELCOME_MESSAGE_MAX_LENGTH) as OrganizationSettingValueMap[K]
  }
  if (key === 'agent.custom_instructions') {
    if (!Array.isArray(raw)) return [] as unknown as OrganizationSettingValueMap[K]
    const items: AgentCustomInstruction[] = raw.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return []
      const record = entry as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.content !== 'string' || typeof record.enabled !== 'boolean') return []
      const content = record.content.trim()
      if (!content) return []
      return [{ id: record.id, content, enabled: record.enabled }]
    })
    return items as OrganizationSettingValueMap[K]
  }
  return ORGANIZATION_SETTING_DEFAULTS[key]
}

export async function getOrganizationSettings<K extends OrganizationSettingKey>(
  orgId: string,
  keys: readonly K[],
): Promise<Pick<OrganizationSettingValueMap, K>> {
  for (const key of keys) assertAllowedKey(key)
  const result = {} as Pick<OrganizationSettingValueMap, K>
  for (const key of keys) {
    result[key] = normalizeSettingValue(key, ORGANIZATION_SETTING_DEFAULTS[key])
  }
  if (!keys.length) return result

  const rows = await useDB()
    .select({ key: organizationSetting.key, value: organizationSetting.value })
    .from(organizationSetting)
    .where(and(
      eq(organizationSetting.orgId, orgId),
      inArray(organizationSetting.key, [...keys]),
    ))

  for (const row of rows) {
    if (!ALLOWED_SETTING_KEYS.has(row.key)) continue
    const k = row.key as K
    result[k] = normalizeSettingValue(k, row.value)
  }
  return result
}

export async function readOrganizationSettingsPool<K extends OrganizationSettingKey>(
  pool: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  orgId: string,
  keys: readonly K[],
): Promise<Pick<OrganizationSettingValueMap, K>> {
  for (const key of keys) assertAllowedKey(key)
  const result = {} as Pick<OrganizationSettingValueMap, K>
  for (const key of keys) {
    result[key] = normalizeSettingValue(key, ORGANIZATION_SETTING_DEFAULTS[key])
  }
  if (!keys.length) return result

  const { rows } = await pool.query<{ key: string; value: unknown }>(
    'SELECT key, value FROM organization_setting WHERE org_id = $1 AND key = ANY($2::text[])',
    [orgId, [...keys]],
  )
  for (const row of rows) {
    if (!ALLOWED_SETTING_KEYS.has(row.key)) continue
    const k = row.key as K
    result[k] = normalizeSettingValue(k, row.value)
  }
  return result
}

type DbExecutor = Pick<ReturnType<typeof useDB>, 'insert'>

export async function upsertOrganizationSettings(
  db: DbExecutor,
  orgId: string,
  entries: Partial<OrganizationSettingValueMap>,
): Promise<void> {
  const rows = (Object.entries(entries) as [OrganizationSettingKey, OrganizationSettingValueMap[OrganizationSettingKey]][])
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      assertAllowedKey(key)
      return {
        orgId,
        key,
        value: normalizeSettingValue(key, value),
      }
    })
  if (!rows.length) return

  await db
    .insert(organizationSetting)
    .values(rows)
    .onConflictDoUpdate({
      target: [organizationSetting.orgId, organizationSetting.key],
      set: {
        value: sql`excluded.value`,
        updatedAt: sql`now()`,
      },
    })
}
