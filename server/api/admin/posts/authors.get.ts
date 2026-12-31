import { eq, desc, sql } from 'drizzle-orm'
import { post, user } from '#layers/feedlog/server/db/schemas'
import { isPlaceholderExternalEmail, resolveExternalDisplayEmailMap } from '#layers/feedlog/server/lib/integrations/slack-identity'

// GET /api/admin/posts/authors — candidate values for the Author filter.
// Not narrowed by the active filters, and merged posts count toward the total.
export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgMember(event)

  const db = useDB()
  const total = sql<number>`cast(count(*) as int)`

  const rows = await db
    .select({
      id: post.authorId,
      name: user.name,
      email: user.email,
      isAnonymous: user.isAnonymous,
      image: user.image,
      count: total,
    })
    .from(post)
    .leftJoin(user, eq(post.authorId, user.id))
    .where(eq(post.orgId, orgId))
    .groupBy(post.authorId, user.name, user.email, user.isAnonymous, user.image)
    .orderBy(desc(total), desc(post.authorId))

  const placeholderIds = rows
    .filter(r => !r.isAnonymous && isPlaceholderExternalEmail(r.email))
    .map(r => r.id)
  const extEmails = await resolveExternalDisplayEmailMap(db, orgId, placeholderIds)

  return {
    data: rows.map(({ isAnonymous, email, ...rest }) => ({
      ...rest,
      email: isAnonymous
        ? null
        : (isPlaceholderExternalEmail(email) ? (extEmails.get(rest.id) ?? null) : email),
    })),
  }
})
