import { z } from 'zod'
import { SUPPORTED_LOCALE_CODES, isSupportedLocale, type LocaleCode } from '../constants/locales'

export const updateMemberPreferenceSchema = z.strictObject({
  notifications: z.strictObject({
    staff_feedback_email_enabled: z.boolean(),
  }).optional(),
  locale: z.enum(SUPPORTED_LOCALE_CODES).nullable().optional(),
  inbox_translation: z.strictObject({
    auto_translate_incoming: z.boolean().optional(),
    auto_translate_replies: z.boolean().optional(),
  }).refine(
    v => v.auto_translate_incoming !== undefined || v.auto_translate_replies !== undefined,
    { message: 'At least one inbox translation field is required' },
  ).optional(),
}).refine(
  value => value.notifications !== undefined || value.locale !== undefined || value.inbox_translation !== undefined,
  { message: 'At least one preference field is required' },
)

export type MemberPreferenceUpdate = z.infer<typeof updateMemberPreferenceSchema>

const storedNotificationsSchema = z.object({
  staff_feedback_email_enabled: z.boolean().default(true),
})

const storedInboxTranslationSchema = z.object({
  auto_translate_incoming: z.boolean().default(true),
  auto_translate_replies: z.boolean().default(false),
})

// Only absent settings inherit defaults. Corrupt data must never opt someone in.
export function resolveMemberNotifications(stored: unknown = {}) {
  return storedNotificationsSchema.parse(stored)
}

export function resolveMemberInboxTranslation(stored: unknown = {}) {
  if (stored === null || stored === undefined) return storedInboxTranslationSchema.parse({})
  return storedInboxTranslationSchema.parse(stored)
}

export function resolveMemberLocale(stored: string | null | undefined): LocaleCode | null {
  return isSupportedLocale(stored) ? stored : null
}

export interface MemberPreferenceResponse {
  notifications: ReturnType<typeof resolveMemberNotifications>
  locale: LocaleCode | null
  inbox_translation: ReturnType<typeof resolveMemberInboxTranslation>
  organization: { id: string; name: string }
  email: string
  role: string
}
