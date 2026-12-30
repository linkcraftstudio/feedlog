import { and, eq, sql } from 'drizzle-orm'
import { uuidv7 } from 'uuidv7'
import { inboxRoute, parseInbox } from '../../../../../lib/inbox/http'
import { inboxFeedbackLinkSchema } from '../../../../../../shared/schemas/integration'
import { board, post, postExternalLink, postSubscription, vote } from '../../../../../db/schemas'
import type { ConversationMetadata } from '../../../../../db/schemas/widget'
import { createPostRecord } from '../../../../../utils/post-create'
import { normalizeFeedbackVisibility } from '../../../../../utils/feedback-visibility'

export default inboxRoute(async ({ event, runtime, orgId, userId, id }) => {
  const input = parseInbox(inboxFeedbackLinkSchema, await readBody(event))

  const { rows: [conv] } = await runtime.pool.query<{
    id: string
    user_id: string
    channel: string | null
    metadata: ConversationMetadata | null
  }>(
    'SELECT id, user_id, channel, metadata FROM conversation WHERE id = $1 AND org_id = $2 LIMIT 1',
    [id, orgId],
  )
  if (!conv) throw createError({ statusCode: 404, message: 'Conversation not found' })

  const { rows: [item] } = await runtime.pool.query<{
    id: string
    author_user_id: string | null
    external_message_id: string | null
  }>(
    'SELECT id, author_user_id, external_message_id FROM conversation_item WHERE id = $1 AND conversation_id = $2 LIMIT 1',
    [input.itemId, id],
  )
  if (!item) throw createError({ statusCode: 404, message: 'Message not found' })

  const requesterUserId = item.author_user_id || conv.user_id
  const slackMeta = conv.channel === 'slack' ? conv.metadata?.slack : undefined
  const provider = slackMeta ? 'slack' : 'inbox'
  const externalTenantId = slackMeta?.teamId ?? ''
  const externalChannelId = slackMeta?.channelId ?? ''
  const externalThreadId = slackMeta?.threadTs ?? id

  const db = useDB()

  if (input.mode === 'create') {
    let targetBoard: { id: string; defaultVisibility: string } | undefined
    if (input.boardId) {
      const [b] = await db
        .select({ id: board.id, defaultVisibility: board.defaultVisibility })
        .from(board)
        .where(and(eq(board.id, input.boardId), eq(board.orgId, orgId)))
        .limit(1)
      if (!b) throw createError({ statusCode: 404, message: 'Board not found' })
      targetBoard = b
    }

    const visibility = normalizeFeedbackVisibility(targetBoard?.defaultVisibility)
    const { created, voteAdded } = await db.transaction(async (tx) => {
      const postRow = await createPostRecord({
        orgId,
        authorId: requesterUserId,
        boardId: input.boardId ?? null,
        visibility,
        title: input.title,
        content: input.content || input.title,
        subscribeAuthor: true,
      }, tx)

      // Link sourceConversationId + initial customer vote + external link atomically
      await tx
        .update(post)
        .set({ sourceConversationId: id })
        .where(eq(post.id, postRow.id))

      const insertedVote = visibility === 'private'
        ? []
        : await tx
            .insert(vote)
            .values({ postId: postRow.id, userId: requesterUserId })
            .onConflictDoNothing()
            .returning()

      if (insertedVote.length > 0) {
        await tx
          .update(post)
          .set({ voteCount: sql`${post.voteCount} + 1` })
          .where(eq(post.id, postRow.id))
      }

      await tx
        .insert(postExternalLink)
        .values({
          id: uuidv7(),
          orgId,
          postId: postRow.id,
          connectionId: slackMeta?.connectionId ?? null,
          provider,
          externalTenantId,
          externalChannelId,
          externalThreadId,
          externalMessageId: item.external_message_id ?? null,
          conversationId: id,
          requesterUserId,
          createdByUserId: userId,
        })
        .onConflictDoNothing()

      return { created: postRow, voteAdded: insertedVote.length }
    })

    publishDomainEvent(event, createDomainEvent({
      name: 'feedback.created',
      orgId,
      userId: requesterUserId,
      data: { feedbackId: created.id, boardId: created.boardId, source: 'portal', messageId: null },
    }))

    setResponseStatus(event, 201)
    return {
      mode: 'create' as const,
      post: {
        id: created.id,
        slug: created.slug,
        title: created.title,
        status: created.status,
        voteCount: created.voteCount + voteAdded,
      },
    }
  }

  // mode === 'existing': link existing post + cast +1 vote on behalf of customer
  const [targetPost] = await db
    .select({
      id: post.id,
      slug: post.slug,
      title: post.title,
      status: post.status,
      voteCount: post.voteCount,
      mergedTo: post.mergedTo,
    })
    .from(post)
    .where(and(eq(post.id, input.postId), eq(post.orgId, orgId)))
    .limit(1)

  if (!targetPost) throw createError({ statusCode: 404, message: 'Feedback not found' })

  const effectivePostId = targetPost.mergedTo ?? targetPost.id
  const { voteAdded, fresh } = await db.transaction(async (tx) => {
    const insertedVote = await tx
      .insert(vote)
      .values({ postId: effectivePostId, userId: requesterUserId })
      .onConflictDoNothing()
      .returning()

    if (insertedVote.length > 0) {
      await tx
        .insert(postSubscription)
        .values({ postId: effectivePostId, userId: requesterUserId })
        .onConflictDoNothing()
      await tx
        .update(post)
        .set({ voteCount: sql`${post.voteCount} + 1` })
        .where(eq(post.id, effectivePostId))
    }

    await tx
      .insert(postExternalLink)
      .values({
        id: uuidv7(),
        orgId,
        postId: effectivePostId,
        connectionId: slackMeta?.connectionId ?? null,
        provider,
        externalTenantId,
        externalChannelId,
        externalThreadId,
        externalMessageId: item.external_message_id ?? null,
        conversationId: id,
        requesterUserId,
        createdByUserId: userId,
      })
      .onConflictDoNothing()

    const [freshRow] = await tx
      .select({ id: post.id, slug: post.slug, title: post.title, status: post.status, voteCount: post.voteCount })
      .from(post)
      .where(eq(post.id, effectivePostId))
      .limit(1)

    return { voteAdded: insertedVote.length > 0, fresh: freshRow }
  })

  return {
    mode: 'existing' as const,
    voteAdded,
    post: fresh ?? {
      id: targetPost.id,
      slug: targetPost.slug,
      title: targetPost.title,
      status: targetPost.status,
      voteCount: targetPost.voteCount + (voteAdded ? 1 : 0),
    },
  }
})
