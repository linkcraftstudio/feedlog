import { pgTable, text, jsonb, timestamp, primaryKey } from 'drizzle-orm/pg-core'
import { relations } from 'drizzle-orm'
import { organization } from './auth'

export const organizationSetting = pgTable('organization_setting', {
  orgId: text('org_id').notNull(),
  key: text('key').notNull(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.key] }),
])

export const organizationSettingRelations = relations(organizationSetting, ({ one }) => ({
  organization: one(organization, { fields: [organizationSetting.orgId], references: [organization.id] }),
}))
