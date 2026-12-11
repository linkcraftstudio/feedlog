import { pgTable, varchar, text, jsonb, timestamp, primaryKey, index } from 'drizzle-orm/pg-core'
import type { Content } from '../../../shared/agent/content'

export type ContentTranslationEntityType = 'post' | 'comment' | 'board' | 'portal_welcome' | 'conversation_item'

export interface ContentTranslationPayload {
  title?: string
  excerpt?: string | null
  content?: string
  parts?: Content['parts']
}

export const contentTranslation = pgTable('content_translation', {
  entityType: varchar('entity_type', { length: 24 })
    .$type<ContentTranslationEntityType>()
    .notNull(),
  entityId: text('entity_id').notNull(),
  locale: varchar({ length: 16 }).notNull(),
  orgId: text('org_id').notNull(),
  sourceLocale: varchar('source_locale', { length: 16 }),
  sourceHash: varchar('source_hash', { length: 64 }).notNull(),
  status: varchar({ length: 16 }).$type<'pending' | 'ready' | 'failed'>().notNull().default('pending'),
  payload: jsonb().$type<ContentTranslationPayload>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.entityType, t.entityId, t.locale] }),
  index('idx_content_translation_org_status').on(t.orgId, t.status, t.updatedAt),
  index('idx_content_translation_entity').on(t.entityType, t.entityId),
])
