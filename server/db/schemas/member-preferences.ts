import { jsonb, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core'
import { member } from './auth'

export const memberPreference = pgTable('member_preference', {
  memberId: text('member_id').primaryKey().references(() => member.id, { onDelete: 'cascade' }),
  notifications: jsonb().$type<{ staff_feedback_email_enabled?: boolean }>().notNull().default({}),
  locale: varchar({ length: 16 }),
  inboxTranslation: jsonb('inbox_translation')
    .$type<{ auto_translate_incoming?: boolean; auto_translate_replies?: boolean }>()
    .notNull()
    .default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
})
