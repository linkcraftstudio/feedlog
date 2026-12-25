import { and, eq } from 'drizzle-orm'
import { post, postSubscription } from '#layers/feedlog/server/db/schemas'
import { contentTransaction, isModerator } from '#layers/feedlog/server/services/content-context'
import { lockFeedback } from '#layers/feedlog/server/services/feedback-lock'
import { assertCanViewFeedback } from '#layers/feedlog/server/utils/feedback-visibility'
import { isActorAdmin } from '#layers/feedlog/shared/utils/notifications'

const notFound = () => createError({ statusCode: 404, message: 'Post not found' })

// POST /api/posts/:postId/subscription — subscribe to this post. A row means
// subscribed. Idempotent. Admins are refused: they don't receive post-thread
// mail, so a row would only become dead data skipped at send time.
//
// Runs under the feedback lock so it serializes with a public → private switch,
// which drops unauthorized external subscriptions in the same lock.
export default defineEventHandler(async (event) => {
  const { session, orgId } = await requireAuthInOrg(event)
  const postId = getRouterParam(event, 'postId')!

  await contentTransaction(event, orgId, session.user.id, async (context) => {
    await lockFeedback(context)
    const [p] = await context.db.select({ id: post.id, visibility: post.visibility, authorId: post.authorId }).from(post)
      .where(and(eq(post.id, postId), eq(post.orgId, orgId))).limit(1)
    if (!p) throw notFound()
    assertCanViewFeedback(p, { userId: session.user.id, role: context.role }, notFound)
    if (isModerator(context) || isActorAdmin(session, orgId)) {
      throw createError({ statusCode: 403, message: 'Admins do not subscribe to posts' })
    }
    await context.db.insert(postSubscription)
      .values({ postId, userId: session.user.id })
      .onConflictDoNothing()
  })

  return { subscribed: true }
})
