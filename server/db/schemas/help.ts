import { pgTable, uuid, text, varchar, integer, boolean, timestamp, index, uniqueIndex, customType, jsonb, primaryKey } from 'drizzle-orm/pg-core'
import { relations } from 'drizzle-orm'
import { uuidv7 } from 'uuidv7'
import { organization } from './auth'
import type { HelpArticleStatus, HelpCollectionIcon } from '../../../shared/constants/help'

const tsvector = customType<{ data: string; driverParam: string }>({
  dataType() {
    return 'tsvector'
  },
})

export const helpCollection = pgTable('help_collection', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull(),
  name: varchar({ length: 100 }).notNull(),
  description: varchar({ length: 200 }),
  locales: jsonb().$type<Record<string, { name?: string; description?: string | null }>>().notNull().default({}),
  icon: varchar({ length: 32 }).$type<HelpCollectionIcon>().notNull(),
  visible: boolean().notNull().default(true),
  aiEnabled: boolean('ai_enabled').notNull().default(true),
  position: integer().notNull(),
}, t => [
  index('idx_help_collection_org').on(t.orgId, t.position, t.id),
])

export const helpArticle = pgTable('help_article', {
  id: uuid().primaryKey().$defaultFn(() => uuidv7()),
  orgId: text('org_id').notNull(),
  collectionId: uuid('collection_id').notNull(),
  shortId: varchar('short_id', { length: 6 }).notNull(),
  slug: varchar({ length: 120 }).notNull(),
  status: varchar({ length: 20 }).$type<HelpArticleStatus>().notNull().default('draft'),
  title: varchar({ length: 200 }).notNull(),
  description: varchar({ length: 300 }),
  content: text().notNull(),
  aiEnabled: boolean('ai_enabled').notNull().default(true),
  tsv: tsvector().notNull(),
  position: integer().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('idx_help_article_org_shortid').on(t.orgId, t.shortId),
  index('idx_help_article_collection').on(t.collectionId, t.status, t.position, t.id),
  index('idx_help_article_org_status').on(t.orgId, t.status),
  index('idx_help_article_tsv').using('gin', t.tsv),
])

export const helpArticleLocale = pgTable('help_article_locale', {
  articleId: uuid('article_id').notNull().references(() => helpArticle.id, { onDelete: 'cascade' }),
  locale: varchar({ length: 16 }).notNull(),
  title: varchar({ length: 200 }).notNull().default(''),
  description: varchar({ length: 300 }),
  content: text().notNull().default(''),
  publishedTitle: varchar('published_title', { length: 200 }),
  publishedDescription: varchar('published_description', { length: 300 }),
  publishedContent: text('published_content'),
  status: varchar({ length: 20 }).$type<HelpArticleStatus>().notNull().default('draft'),
  tsv: tsvector().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.articleId, t.locale] }),
  index('idx_help_article_locale_tsv').using('gin', t.tsv),
  index('idx_help_article_locale_lookup').on(t.locale, t.status),
])

export const helpCollectionRelations = relations(helpCollection, ({ one, many }) => ({
  organization: one(organization, { fields: [helpCollection.orgId], references: [organization.id] }),
  articles: many(helpArticle),
}))

export const helpArticleRelations = relations(helpArticle, ({ one, many }) => ({
  organization: one(organization, { fields: [helpArticle.orgId], references: [organization.id] }),
  collection: one(helpCollection, { fields: [helpArticle.collectionId], references: [helpCollection.id] }),
  locales: many(helpArticleLocale),
}))

export const helpArticleLocaleRelations = relations(helpArticleLocale, ({ one }) => ({
  article: one(helpArticle, { fields: [helpArticleLocale.articleId], references: [helpArticle.id] }),
}))
