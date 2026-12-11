import { findOwnMemberPreference, saveMemberPreference } from '../../services/member-preferences'
import { updateMemberPreferenceSchema } from '../../../shared/schemas/member-preference'

export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireOrgMember(event)
  const parsed = updateMemberPreferenceSchema.safeParse(await readBody(event).catch(() => null))
  if (!parsed.success) throw createError({ statusCode: 400, message: 'Invalid member preferences' })
  const db = useDB()
  const row = await findOwnMemberPreference(db, orgId, session.user.id)
  if (!row) throw createError({ statusCode: 403, message: 'Not a member of this organization' })
  const saved = await saveMemberPreference(db, row.memberId, parsed.data)
  if (parsed.data.locale) {
    // Sync user.locale as well so transactional & notification emails follow
    // the personal language saved in Profile -> Language.
    await syncUserLocale(session.user.id, parsed.data.locale)
  }
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return {
    ...saved,
    organization: row.organization,
    email: row.email,
    role: row.role,
  }
})
