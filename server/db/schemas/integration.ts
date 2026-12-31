import { pgTable, uuid, text, varchar, boolean, jsonb, timestamp, index, uniqueIndex, unique } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { uuidv7 } from 'uuidv7'
import { organization, user } from './auth'
import { conversation } from './widget'

export interface SlackNotifyEvents {
  feedbackNewPost: boolean
  changelogPublished: boolean
}

export interface SlackNotifyChannelMeta {
  name: string
  isPrivate: boolean
  isExtShared: boolean
}

export interface SlackConnectionSettings {
  aiReplyEnabled?: boolean
  fbShortcutEnabled?: boolean
  fbDefaultBoardId?: string | null
  fbDoneLoopEnabled?: boolean
  feedbackNotifyChannelIds?: string[]
  changelogNotifyChannelIds?: string[]
  unreadyNotifyChannelIds?: string[]
  notifyChannelMeta?: Record<string, SlackNotifyChannelMeta>
  // Legacy single-channel fields kept optional for seamless migration in normalizeSlackSettings
  notifyChannelId?: string | null
  notifyChannelName?: string | null
  notifyChannelIsPrivate?: boolean
  notifyChannelReady?: boolean
  notifyEvents?: Partial<SlackNotifyEvents> & { feedbackUpdated?: boolean }
  boardFilterIds?: string[]
}

export interface NormalizedSlackSettings {
  aiReplyEnabled: boolean
  fbShortcutEnabled: boolean
  fbDefaultBoardId: string | null
  fbDoneLoopEnabled: boolean
  feedbackNotifyChannelIds: string[]
  changelogNotifyChannelIds: string[]
  unreadyNotifyChannelIds: string[]
  notifyChannelMeta: Record<string, SlackNotifyChannelMeta>
  notifyEvents: SlackNotifyEvents
}

function dedupeChannelIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of ids) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function normalizeSlackSettings(raw?: SlackConnectionSettings | null): NormalizedSlackSettings {
  const legacyChannelId = typeof raw?.notifyChannelId === 'string' && raw.notifyChannelId.trim()
    ? raw.notifyChannelId.trim()
    : null

  const feedbackNotifyChannelIds = Array.isArray(raw?.feedbackNotifyChannelIds)
    ? dedupeChannelIds(raw.feedbackNotifyChannelIds)
    : (legacyChannelId ? [legacyChannelId] : [])

  const changelogNotifyChannelIds = Array.isArray(raw?.changelogNotifyChannelIds)
    ? dedupeChannelIds(raw.changelogNotifyChannelIds)
    : (legacyChannelId ? [legacyChannelId] : [])

  const unreadyNotifyChannelIds = Array.isArray(raw?.unreadyNotifyChannelIds)
    ? dedupeChannelIds(raw.unreadyNotifyChannelIds)
    : (legacyChannelId && raw?.notifyChannelReady === false ? [legacyChannelId] : [])

  const notifyChannelMeta: Record<string, SlackNotifyChannelMeta> = {}
  if (raw?.notifyChannelMeta && typeof raw.notifyChannelMeta === 'object') {
    for (const [id, meta] of Object.entries(raw.notifyChannelMeta)) {
      if (!id || !meta || typeof meta !== 'object') continue
      notifyChannelMeta[id] = {
        name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : id,
        isPrivate: Boolean(meta.isPrivate),
        isExtShared: Boolean(meta.isExtShared),
      }
    }
  }
  if (legacyChannelId && !notifyChannelMeta[legacyChannelId] && raw?.notifyChannelName) {
    notifyChannelMeta[legacyChannelId] = {
      name: raw.notifyChannelName,
      isPrivate: Boolean(raw.notifyChannelIsPrivate),
      isExtShared: false,
    }
  }

  return {
    aiReplyEnabled: raw?.aiReplyEnabled ?? true,
    fbShortcutEnabled: raw?.fbShortcutEnabled ?? true,
    fbDefaultBoardId: raw?.fbDefaultBoardId ?? null,
    fbDoneLoopEnabled: raw?.fbDoneLoopEnabled ?? true,
    feedbackNotifyChannelIds,
    changelogNotifyChannelIds,
    unreadyNotifyChannelIds,
    notifyChannelMeta,
    notifyEvents: {
      feedbackNewPost: raw?.notifyEvents?.feedbackNewPost ?? true,
      changelogPublished: raw?.notifyEvents?.changelogPublished ?? true,
    },
  }
}

export const integrationConnection = pgTable('integration_connection', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
  provider: varchar('provider', { length: 32 }).notNull(),
  externalAccountId: text('external_account_id').notNull(),
  externalAccountName: text('external_account_name').notNull(),
  botExternalId: text('bot_external_id'),
  credentialsEncrypted: text('credentials_encrypted').notNull(),
  scopes: text('scopes'),
  status: varchar('status', { length: 24 }).$type<'active' | 'error' | 'revoked'>().notNull().default('active'),
  statusReason: text('status_reason'),
  settings: jsonb('settings').$type<SlackConnectionSettings>().notNull().default({}),
  installedByUserId: text('installed_by_user_id').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  unique('uq_integration_connection_org_account').on(t.orgId, t.provider, t.externalAccountId),
  uniqueIndex('uq_integration_connection_active_account')
    .on(t.provider, t.externalAccountId)
    .where(sql`${t.status} IN ('active', 'error')`),
  index('idx_integration_connection_org_provider').on(t.orgId, t.provider, t.createdAt),
])

export const integrationChannelBinding = pgTable('integration_channel_binding', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  connectionId: uuid('connection_id').notNull().references(() => integrationConnection.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  provider: varchar('provider', { length: 32 }).notNull().default('slack'),
  externalChannelId: text('external_channel_id').notNull(),
  externalChannelName: text('external_channel_name').notNull(),
  channelType: varchar('channel_type', { length: 24 }).$type<'public' | 'private' | 'shared_external'>().notNull().default('public'),
  isReady: boolean('is_ready').notNull().default(true),
  triggerMode: varchar('trigger_mode', { length: 16 }).$type<'all' | 'mention'>().notNull().default('all'),
  enabled: boolean('enabled').notNull().default(true),
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  unique('uq_integration_channel_binding').on(t.connectionId, t.externalChannelId),
  uniqueIndex('uq_integration_channel_active_global')
    .on(t.provider, t.externalChannelId)
    .where(sql`${t.enabled} = true`),
  index('idx_integration_channel_lookup').on(t.connectionId, t.externalChannelId).where(sql`${t.enabled} = true`),
])

export const externalIdentity = pgTable('external_identity', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
  provider: varchar('provider', { length: 32 }).notNull(),
  externalTenantId: text('external_tenant_id').notNull(),
  externalUserId: text('external_user_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  displayName: text('display_name'),
  avatarUrl: text('avatar_url'),
  email: text('email'),
  syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('uq_external_identity_provider_user').on(t.orgId, t.provider, t.externalTenantId, t.externalUserId),
  index('idx_external_identity_user').on(t.userId),
  index('idx_external_identity_org_user').on(t.orgId, t.userId),
])

export const postExternalLink = pgTable('post_external_link', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull(),
  postId: uuid('post_id').notNull(),
  connectionId: uuid('connection_id').references(() => integrationConnection.id, { onDelete: 'set null' }),
  provider: varchar('provider', { length: 32 }).notNull(),
  externalTenantId: text('external_tenant_id').notNull().default(''),
  externalChannelId: text('external_channel_id').notNull().default(''),
  externalThreadId: text('external_thread_id').notNull().default(''),
  externalMessageId: text('external_message_id'),
  conversationId: uuid('conversation_id').references(() => conversation.id, { onDelete: 'set null' }),
  requesterUserId: text('requester_user_id').references(() => user.id, { onDelete: 'set null' }),
  createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
  lastNotifiedStatus: varchar('last_notified_status', { length: 24 }),
  doneNotifiedAt: timestamp('done_notified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('uq_post_external_link').on(t.orgId, t.postId, t.provider, t.externalTenantId, t.externalChannelId, t.externalThreadId),
  index('idx_post_external_link_post').on(t.orgId, t.postId),
  index('idx_post_external_link_conv').on(t.orgId, t.conversationId).where(sql`${t.conversationId} IS NOT NULL`),
])

export const conversationExternalThread = pgTable('conversation_external_thread', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull(),
  channel: text('channel').notNull(),
  externalThreadKey: text('external_thread_key').notNull(),
  conversationId: uuid('conversation_id').notNull().references(() => conversation.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('uq_conversation_external_thread_key').on(t.orgId, t.channel, t.externalThreadKey),
  index('idx_conversation_external_thread_conv').on(t.conversationId),
])
