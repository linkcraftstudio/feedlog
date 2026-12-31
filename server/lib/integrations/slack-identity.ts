import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { uuidv7 } from 'uuidv7'
import { externalIdentity, user } from '../../db/schemas'
import { slackApi } from './slack-client'

export const EXTERNAL_PLACEHOLDER_EMAIL_SUFFIX = '@external.feedlog.invalid'

export function isPlaceholderExternalEmail(email?: string | null): boolean {
  return Boolean(email && email.toLowerCase().endsWith(EXTERNAL_PLACEHOLDER_EMAIL_SUFFIX))
}

export async function resolveExternalDisplayEmail(
  db: DrizzleLike,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ email: externalIdentity.email })
    .from(externalIdentity)
    .where(and(
      eq(externalIdentity.orgId, orgId),
      eq(externalIdentity.userId, userId),
      isNotNull(externalIdentity.email),
    ))
    .orderBy(desc(externalIdentity.syncedAt))
    .limit(1)
  return row?.email && !isPlaceholderExternalEmail(row.email) ? row.email : null
}

export async function resolveExternalDisplayEmailMap(
  db: DrizzleLike,
  orgId: string,
  userIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const uniqueIds = [...new Set(userIds.filter(Boolean))]
  if (!uniqueIds.length) return out

  const rows = await db
    .select({ userId: externalIdentity.userId, email: externalIdentity.email })
    .from(externalIdentity)
    .where(and(
      eq(externalIdentity.orgId, orgId),
      inArray(externalIdentity.userId, uniqueIds),
      isNotNull(externalIdentity.email),
    ))
    .orderBy(desc(externalIdentity.syncedAt))

  for (const r of rows) {
    if (!out.has(r.userId) && r.email && !isPlaceholderExternalEmail(r.email)) {
      out.set(r.userId, r.email)
    }
  }
  return out
}

export function buildSlackPlaceholderEmail(orgId: string, teamId: string, slackUserId: string): string {
  const safeOrg = orgId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'org'
  const safeTeam = teamId.replace(/[^a-zA-Z0-9_-]/g, '') || 'team'
  const safeUser = slackUserId.replace(/[^a-zA-Z0-9_-]/g, '') || 'user'
  return `slack_${safeOrg}_${safeTeam}_${safeUser}${EXTERNAL_PLACEHOLDER_EMAIL_SUFFIX}`.toLowerCase()
}

export interface ResolvedSlackUser {
  userId: string
  userTeamId: string
  name: string
  avatarUrl: string | null
  email: string | null
}

type DrizzleLike = ReturnType<typeof useDB>

export interface ResolveSlackUserInput {
  orgId: string
  botToken: string
  workspaceTeamId: string
  slackUserId: string
  fallbackName?: string
  slackUserInfoFetcher?: (slackUserId: string) => Promise<{
    teamId?: string
    name?: string
    avatarUrl?: string | null
    email?: string | null
  } | null>
}

const IDENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000

async function fetchSlackUserInfoDefault(botToken: string, slackUserId: string) {
  const res = await slackApi<{
    user?: {
      team_id?: string
      real_name?: string
      name?: string
      profile?: {
        display_name?: string
        real_name?: string
        email?: string
        image_192?: string
        image_72?: string
      }
    }
  }>('users.info', botToken, { user: slackUserId }, 'query')

  if (!res.ok || !res.user) return null
  const u = res.user
  const name = u.profile?.display_name?.trim()
    || u.profile?.real_name?.trim()
    || u.real_name?.trim()
    || u.name?.trim()
    || undefined
  const avatarUrl = u.profile?.image_192 || u.profile?.image_72 || null
  const email = u.profile?.email?.trim().toLowerCase() || null
  return {
    teamId: u.team_id || undefined,
    name,
    avatarUrl,
    email,
  }
}

export async function resolveSlackUser(
  db: DrizzleLike,
  input: ResolveSlackUserInput,
): Promise<ResolvedSlackUser> {
  // 1. Check cached external_identity strictly scoped by (orgId, provider='slack', externalUserId)
  // Note: for Slack Connect external users, their user.team_id may differ from workspaceTeamId,
  // so check exact workspaceTeamId first and then any slack identity within the SAME orgId.
  const cachedRows = await db
    .select()
    .from(externalIdentity)
    .where(and(
      eq(externalIdentity.orgId, input.orgId),
      eq(externalIdentity.provider, 'slack'),
      eq(externalIdentity.externalUserId, input.slackUserId),
    ))
    .limit(5)

  const cached = cachedRows.find(r => r.externalTenantId === input.workspaceTeamId) ?? cachedRows[0]
  let cachedUserNeedsRebind = false
  if (cached) {
    const [cachedUser] = await db
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, cached.userId))
      .limit(1)
    if (cachedUser && !isPlaceholderExternalEmail(cachedUser.email)) {
      cachedUserNeedsRebind = true
    }
  }
  if (cached && !cachedUserNeedsRebind && Date.now() - cached.syncedAt.getTime() < IDENTITY_CACHE_TTL_MS) {
    return {
      userId: cached.userId,
      userTeamId: cached.externalTenantId,
      name: cached.displayName || input.fallbackName || `Slack User (${input.slackUserId})`,
      avatarUrl: cached.avatarUrl,
      email: isPlaceholderExternalEmail(cached.email) ? null : cached.email,
    }
  }

  // 2. Fetch fresh profile from Slack users.info
  const info = input.slackUserInfoFetcher
    ? await input.slackUserInfoFetcher(input.slackUserId)
    : await fetchSlackUserInfoDefault(input.botToken, input.slackUserId)

  const userTeamId = info?.teamId || cached?.externalTenantId || input.workspaceTeamId
  const displayName = info?.name || cached?.displayName || input.fallbackName || `Slack User (${input.slackUserId})`
  const avatarUrl = info?.avatarUrl ?? cached?.avatarUrl ?? null
  const realEmail = info?.email && !isPlaceholderExternalEmail(info.email) ? info.email : null

  // 3. Resolve or mint an org-scoped Slack placeholder user row (never merge into FeedLog
  // admin/member user rows by email). Every Slack sender keeps their Slack display name & avatar,
  // while Slack Connect internal-colleague filtering relies solely on `user.team_id`.
  let targetUserId = cachedUserNeedsRebind ? null : (cached?.userId ?? null)

  if (!targetUserId) {
    const emailToStore = buildSlackPlaceholderEmail(input.orgId, userTeamId, input.slackUserId)
    const [existingPlaceholder] = await db
      .select({ id: user.id })
      .from(user)
      .where(sql`lower(${user.email}) = ${emailToStore}`)
      .limit(1)

    if (existingPlaceholder) {
      targetUserId = existingPlaceholder.id
      await db
        .update(user)
        .set({ name: displayName, image: avatarUrl })
        .where(eq(user.id, existingPlaceholder.id))
    } else {
      const newUserId = nanoid()
      const [inserted] = await db
        .insert(user)
        .values({
          id: newUserId,
          name: displayName,
          email: emailToStore,
          emailVerified: false,
          image: avatarUrl,
          isAnonymous: false,
        })
        .onConflictDoNothing()
        .returning({ id: user.id })

      if (inserted) {
        targetUserId = inserted.id
      } else {
        const [raced] = await db
          .select({ id: user.id })
          .from(user)
          .where(sql`lower(${user.email}) = ${emailToStore}`)
          .limit(1)
        targetUserId = raced!.id
      }
    }
  }

  // 4. Upsert org-scoped external_identity cache
  await db
    .insert(externalIdentity)
    .values({
      id: uuidv7(),
      orgId: input.orgId,
      provider: 'slack',
      externalTenantId: userTeamId,
      externalUserId: input.slackUserId,
      userId: targetUserId,
      displayName,
      avatarUrl,
      email: realEmail,
      syncedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        externalIdentity.orgId,
        externalIdentity.provider,
        externalIdentity.externalTenantId,
        externalIdentity.externalUserId,
      ],
      set: {
        userId: targetUserId,
        displayName,
        avatarUrl,
        email: realEmail,
        syncedAt: new Date(),
      },
    })

  return {
    userId: targetUserId,
    userTeamId,
    name: displayName,
    avatarUrl,
    email: realEmail,
  }
}
