import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { normalizeLocale } from '../../shared/constants/locales'
import { member, organization, user } from '../db/schemas/auth'
import { memberPreference } from '../db/schemas/member-preferences'
import {
  resolveMemberInboxTranslation,
  resolveMemberLocale,
  resolveMemberNotifications,
  type MemberPreferenceUpdate,
} from '../../shared/schemas/member-preference'

type PreferenceDB = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert'>

export async function findOwnMemberPreference(db: PreferenceDB, orgId: string, userId: string) {
  const [row] = await db.select({
    memberId: member.id,
    role: member.role,
    email: user.email,
    organization: { id: organization.id, name: organization.name },
    preference: memberPreference,
  }).from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .leftJoin(memberPreference, eq(memberPreference.memberId, member.id))
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1)
  return row
}

export async function saveMemberNotifications(
  db: PreferenceDB,
  memberId: string,
  notifications: NonNullable<MemberPreferenceUpdate['notifications']>,
) {
  const [row] = await db.insert(memberPreference).values({ memberId, notifications })
    .onConflictDoUpdate({
      target: memberPreference.memberId,
      // Merge at the write, including competing first inserts, so unrelated keys survive.
      set: {
        notifications: sql`${memberPreference.notifications} || ${JSON.stringify(notifications)}::jsonb`,
        updatedAt: new Date(),
      },
    })
    .returning({ notifications: memberPreference.notifications })
  return resolveMemberNotifications(row!.notifications)
}

export async function saveMemberPreference(
  db: PreferenceDB,
  memberId: string,
  input: MemberPreferenceUpdate,
) {
  const updateSet: Record<string, unknown> = {
    updatedAt: new Date(),
  }
  if (input.notifications !== undefined) {
    updateSet.notifications = sql`${memberPreference.notifications} || ${JSON.stringify(input.notifications)}::jsonb`
  }
  if (input.locale !== undefined) {
    updateSet.locale = input.locale
  }
  if (input.inbox_translation !== undefined) {
    updateSet.inboxTranslation = sql`${memberPreference.inboxTranslation} || ${JSON.stringify(input.inbox_translation)}::jsonb`
  }

  const [row] = await db.insert(memberPreference).values({
    memberId,
    notifications: input.notifications ?? {},
    locale: input.locale ?? null,
    inboxTranslation: input.inbox_translation ?? {},
  })
    .onConflictDoUpdate({
      target: memberPreference.memberId,
      set: updateSet,
    })
    .returning({
      notifications: memberPreference.notifications,
      locale: memberPreference.locale,
      inboxTranslation: memberPreference.inboxTranslation,
    })

  return {
    notifications: resolveMemberNotifications(row!.notifications),
    locale: resolveMemberLocale(row!.locale),
    inbox_translation: resolveMemberInboxTranslation(row!.inboxTranslation),
  }
}

export async function findStaffFeedbackRecipients(db: PreferenceDB, orgId: string, actorId: string) {
  const rows = await db.select({
    userId: member.userId,
    email: user.email,
    userLocale: user.locale,
    preference: {
      notifications: memberPreference.notifications,
      locale: memberPreference.locale,
    },
  }).from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .leftJoin(memberPreference, eq(memberPreference.memberId, member.id))
    .where(and(
      eq(member.organizationId, orgId),
      inArray(member.role, ['owner', 'manager']),
      isNull(member.suspendedAt),
      ne(member.userId, actorId),
    ))
  return rows.filter(row => resolveMemberNotifications(row.preference?.notifications).staff_feedback_email_enabled)
    .map(({ userId, email, userLocale, preference }) => ({
      userId,
      email,
      locale: resolveMemberLocale(preference?.locale) ?? normalizeLocale(userLocale),
    }))
}
