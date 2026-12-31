import { timestampCursorKey } from './query-pagination'
import { isPlaceholderExternalEmail, resolveExternalDisplayEmail } from '../lib/integrations/slack-identity'
import { feedbackSummaryFields } from './feedback-queries'
import { assertCanViewFeedback, canViewFeedback, normalizeFeedbackVisibility } from '../utils/feedback-visibility'
import type { FeedbackVisibility } from '../../shared/utils/feedback-visibility'
import { postFilterConditions, type PostFilter } from '../utils/postFilterConditions'
import { eq, and, desc, asc, sql, inArray } from 'drizzle-orm'
import { post, user, vote, conversation } from '../db/schemas'
import {
  computeTranslationHash,
  fillStaticSamplePostTranslations,
  readCachedTranslations,
  translateWithCache,
  type CachedTranslationEntry,
} from '../lib/translation'
import { normalizeLocale } from '../../shared/constants/locales'
import { generateExcerpt } from '../../shared/utils/markdown'
import type { ContentReader } from './content-context'
import { z } from 'zod'
import { encodeWebCursor, decodeWebCursor } from './web-pagination'
import { createError } from 'h3'

export interface ReadTranslateControl {
  allowTranslate: boolean
  glossary: string[]
}

async function hydratePostTranslations(
  db: ContentReader['db'],
  orgId: string,
  rows: Array<{ id: string; title: string; content: string; excerpt?: string | null }>,
  targetLocale: ReturnType<typeof normalizeLocale>,
  translate?: ReadTranslateControl,
): Promise<Map<string, CachedTranslationEntry>> {
  if (!targetLocale || !rows.length) return new Map()
  if (translate?.allowTranslate) {
    return translateWithCache(
      {
        db,
        orgId,
        entityType: 'post',
        targetLocale,
        glossary: translate.glossary,
        context: 'Product feedback post',
        items: rows.map((r) => {
          const fields: Record<string, string> = { title: r.title, content: r.content }
          if (r.excerpt) fields.excerpt = r.excerpt
          return {
            id: r.id,
            sourceHash: computeTranslationHash({ title: r.title, content: r.content }),
            fields,
            buildPayload: f => ({
              ...(f.title !== undefined ? { title: f.title } : {}),
              ...(f.content !== undefined ? { content: f.content } : {}),
              ...(f.content ? { excerpt: f.excerpt ?? generateExcerpt(f.content) } : {}),
            }),
          }
        }),
      },
    ).catch(() => new Map())
  }
  const cached = await readCachedTranslations(
    db,
    'post',
    rows.map(r => r.id),
    targetLocale,
    new Map(rows.map(r => [r.id, computeTranslationHash({ title: r.title, content: r.content })])),
  ).catch(() => new Map<string, CachedTranslationEntry>())
  return fillStaticSamplePostTranslations(cached, rows, targetLocale)
}

export async function listPublicFeedback(
  context: ContentReader,
  input: { boardId?: string; status?: string[]; sort: string; order: string; cursor?: string; pageSize: number; locale?: string; ids?: string[]; translate?: ReadTranslateControl; includePrivate?: boolean; publicOnly?: boolean; isTeamMember?: boolean },
  viewerId?: string,
) {
  const { db, orgId } = context
  const { boardId, status, sort, order, cursor, pageSize, ids, translate } = input
  // Public roadmap pagination explicitly sets publicOnly; otherwise the portal
  // shows public feedback + the signed-in author's own private feedback (or all
  // feedback for verified active team members).
  const visibility: FeedbackVisibility[] | undefined = input.publicOnly ? ['public'] : undefined
  const viewerScope = input.publicOnly
    ? undefined
    : { userId: viewerId, isTeamMember: Boolean(input.isTeamMember || input.includePrivate) }
  const conditions = ids?.length
    ? postFilterConditions({ orgId, visibility, viewerScope })
    : postFilterConditions({ orgId, visibility, viewerScope, boardId: boardId ? [boardId] : undefined, status })

  if (ids?.length) {
    conditions.push(inArray(post.id, ids))
  } else if (cursor) {
    const decoded = decodeWebCursor(cursor)
    if (decoded) {
      if (sort === 'votes') {
        if (order === 'desc') {
          conditions.push(sql`(${post.voteCount}, ${post.id}) < (${decoded.s}::int, ${decoded.id}::uuid)`)
        } else {
          conditions.push(sql`(${post.voteCount}, ${post.id}) > (${decoded.s}::int, ${decoded.id}::uuid)`)
        }
      } else {
        if (order === 'desc') {
          conditions.push(sql`(${post.createdAt}, ${post.id}) < (${decoded.s}::timestamptz, ${decoded.id}::uuid)`)
        } else {
          conditions.push(sql`(${post.createdAt}, ${post.id}) > (${decoded.s}::timestamptz, ${decoded.id}::uuid)`)
        }
      }
    }
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined
  const orderFn = order === 'desc' ? desc : asc
  const sortCol = sort === 'votes' ? post.voteCount : post.createdAt

  const result = await db
    .select({
      ...feedbackSummaryFields,
      excerpt: post.excerpt,
      content: post.content,
      status: post.status,
      boardId: post.boardId,
      voteCount: post.voteCount,
      commentCount: post.commentCount,
      mergedCount: sql<number>`(SELECT count(*)::int FROM post p2 WHERE p2.merged_to = ${post.id})`,
      authorId: post.authorId,
      authorName: user.name,
      authorImage: user.image,
      authorIsAnonymous: user.isAnonymous,
      createdAt: post.createdAt,
      cursorKey: timestampCursorKey(post.createdAt),
    })
    .from(post)
    .leftJoin(user, eq(post.authorId, user.id))
    .where(whereClause)
    .orderBy(orderFn(sortCol), orderFn(post.id))
    .limit(ids?.length || pageSize + 1)

  // Batch query hasVoted when authenticated
  let votedPostIds = new Set<string>()
  if (viewerId && result.length > 0) {
    const postIds = result.map(r => r.id)
    const votes = await db
      .select({ postId: vote.postId })
      .from(vote)
      .where(and(
        eq(vote.userId, viewerId!),
        inArray(vote.postId, postIds),
      ))
    votedPostIds = new Set(votes.map(v => v.postId))
  }

  const hasMore = !ids?.length && result.length > pageSize
  const items = hasMore ? result.slice(0, pageSize) : result

  const targetLocale = normalizeLocale(input.locale)
  const cachedTranslations = await hydratePostTranslations(db, orgId, items, targetLocale, translate)

  const data: PostListItem[] = items.map((r) => {
    const cached = cachedTranslations.get(r.id)
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      excerpt: r.excerpt,
      status: r.status,
      visibility: normalizeFeedbackVisibility(r.visibility),
      boardId: r.boardId,
      voteCount: r.voteCount,
      commentCount: r.commentCount,
      mergedCount: r.mergedCount,
      hasVoted: votedPostIds.has(r.id),
      author: { id: r.authorId, name: r.authorName, image: r.authorImage, isAnonymous: !!r.authorIsAnonymous },
      createdAt: r.createdAt.toISOString(),
      ...(targetLocale && cached
        ? {
            translation: {
              locale: targetLocale,
              sourceLocale: cached.sourceLocale,
              title: cached.payload.title,
              excerpt: cached.payload.excerpt ?? null,
            },
          }
        : {}),
    }
  })

  const lastItem = data[data.length - 1]
  const nextCursor = hasMore && lastItem
    ? encodeWebCursor({ s: sort === 'votes' ? lastItem.voteCount : items.at(-1)!.cursorKey, id: lastItem.id })
    : null

  return { data, pagination: { nextCursor } }
}

export async function getFeedbackDetail(context: ContentReader, slug: string, viewerId: string | undefined, role: string | null, localeInput?: string, translate?: ReadTranslateControl) {
  const { db, orgId } = context
  const [row] = await db
    .select({
      id: post.id,
      sourceConversationId: post.sourceConversationId,
      slug: post.slug,
      title: post.title,
      content: post.content,
      status: post.status,
      visibility: post.visibility,
      boardId: post.boardId,
      voteCount: post.voteCount,
      commentCount: post.commentCount,
      mergedTo: post.mergedTo,
      mergedCount: sql<number>`(SELECT count(*)::int FROM post p2 WHERE p2.merged_to = ${post.id})`,
      authorId: post.authorId,
      authorName: user.name,
      authorImage: user.image,
      authorEmail: user.email,
      authorIsAnonymous: user.isAnonymous,
      createdAt: post.createdAt,
      cursorKey: timestampCursorKey(post.createdAt),
      updatedAt: post.updatedAt,
    })
    .from(post)
    .leftJoin(user, eq(post.authorId, user.id))
    .where(and(eq(post.slug, slug), eq(post.orgId, orgId)))
    .limit(1)

  if (!row) {
    throw createError({ statusCode: 404, message: 'Post not found' })
  }
  assertCanViewFeedback({ visibility: row.visibility, authorId: row.authorId }, { userId: viewerId, role }, () => createError({ statusCode: 404, message: 'Post not found' }))

  // hasVoted: for canonical posts, check across merge family tree
  let hasVoted = false
  if (viewerId) {
    if (!row.mergedTo && (row.mergedCount as number) > 0) {
      // Canonical with merged posts: check across family tree
      const [result] = await db.execute(sql`
        WITH RECURSIVE family AS (
          SELECT id FROM post WHERE id = ${row.id}
          UNION ALL
          SELECT p.id FROM post p JOIN family f ON p.merged_to = f.id
        )
        SELECT EXISTS(
          SELECT 1 FROM vote WHERE user_id = ${viewerId!} AND post_id IN (SELECT id FROM family)
        ) as voted
      `)
      hasVoted = !!result?.voted
    } else {
      const [v] = await db
        .select({ postId: vote.postId })
        .from(vote)
        .where(and(eq(vote.postId, row.id), eq(vote.userId, viewerId!)))
        .limit(1)
      hasVoted = !!v
    }
  }

  // subscribed: is the current user on this post's notification list, across
  // the whole merge family. Drives the sidebar subscribe card's button state.
  let subscribed = false
  if (viewerId) {
    const [result] = await db.execute(sql`
      WITH RECURSIVE family AS (
        SELECT id FROM post WHERE id = ${row.id}
        UNION ALL
        SELECT p.id FROM post p JOIN family f ON p.merged_to = f.id
      )
      SELECT EXISTS(
        SELECT 1 FROM post_subscription WHERE user_id = ${viewerId!} AND post_id IN (SELECT id FROM family)
      ) as subscribed
    `)
    subscribed = !!result?.subscribed
  }

  // Gates author.email below: shipping it to end users would hand every
  // reporter's address to anyone who opens a post.
  //
  // A guest's address is a reserved-domain placeholder nobody can write to, so it
  // is withheld from staff as well — showing it only invites someone to try.
  const canReadInbox = role === 'owner' || role === 'manager'
  const isStaff = !!role
  let resolvedAuthorEmail: string | null = null
  if (isStaff && !row.authorIsAnonymous) {
    resolvedAuthorEmail = isPlaceholderExternalEmail(row.authorEmail)
      ? await resolveExternalDisplayEmail(db, orgId, row.authorId)
      : row.authorEmail
  }

  // Fetch the display title only after the same permission check as the source ID.
  let sourceConversationTitle: string | null = null
  if (canReadInbox && row.sourceConversationId) {
    const [source] = await db.select({ title: conversation.title }).from(conversation)
      .where(and(eq(conversation.id, row.sourceConversationId), eq(conversation.orgId, orgId))).limit(1)
    sourceConversationTitle = source?.title ?? null
  }

  // If merged, fetch canonical post info
  let canonicalPost: { slug: string; title: string } | undefined
  if (row.mergedTo) {
    const [cp] = await db
      .select({ slug: post.slug, title: post.title, visibility: post.visibility, authorId: post.authorId })
      .from(post)
      .where(eq(post.id, row.mergedTo))
      .limit(1)
    if (cp && canViewFeedback(cp, { userId: viewerId, role })) {
      canonicalPost = { slug: cp.slug, title: cp.title }
    }
  }

  const targetLocale = normalizeLocale(localeInput)
  const cachedMap = await hydratePostTranslations(db, orgId, [row], targetLocale, translate)
  const cachedTranslation = cachedMap.get(row.id)

  return {
    id: row.id,
    ...(canReadInbox ? { sourceConversationId: row.sourceConversationId, sourceConversationTitle } : {}),
    slug: row.slug,
    title: row.title,
    content: row.content,
    status: row.status,
    visibility: normalizeFeedbackVisibility(row.visibility),
    boardId: row.boardId,
    voteCount: row.voteCount,
    commentCount: row.commentCount,
    mergedTo: row.mergedTo,
    mergedCount: row.mergedCount,
    hasVoted,
    subscribed,
    author: {
      id: row.authorId,
      name: row.authorName,
      image: row.authorImage,
      isAnonymous: !!row.authorIsAnonymous,
      ...(resolvedAuthorEmail ? { email: resolvedAuthorEmail } : {}),
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    canonicalPost,
    ...(targetLocale && cachedTranslation
      ? {
          translation: {
            locale: targetLocale,
            sourceLocale: cachedTranslation.sourceLocale,
            title: cachedTranslation.payload.title,
            content: cachedTranslation.payload.content,
          },
        }
      : {}),
  }
}

export async function listManagementFeedback(context: ContentReader, input: { filter: PostFilter; sort: string; order: string; page: number; pageSize: number; sourceConversationId?: string; locale?: string; ids?: string[]; translate?: ReadTranslateControl }) {
  const { db, orgId } = context
  const { filter, sort, order, page, pageSize, sourceConversationId, locale, ids, translate } = input
  const offset = (page - 1) * pageSize
  const filters = ids?.length ? postFilterConditions({ orgId }) : postFilterConditions({ ...filter, orgId })
  if (ids?.length) {
    filters.push(inArray(post.id, ids))
  } else if (sourceConversationId !== undefined) {
    const parsed = z.uuid().safeParse(sourceConversationId)
    if (!parsed.success) throw createError({ statusCode: 422, message: 'Invalid source conversation' })
    const [source] = await db.select({ id: conversation.id }).from(conversation).where(and(eq(conversation.id, parsed.data), eq(conversation.orgId, orgId))).limit(1)
    if (!source) throw createError({ statusCode: 404, message: 'Conversation not found' })
    filters.push(sql`(${post.sourceConversationId} = ${parsed.data}::uuid OR EXISTS (SELECT 1 FROM post_external_link pel WHERE pel.org_id = ${post.orgId} AND pel.post_id = ${post.id} AND pel.conversation_id = ${parsed.data}::uuid))`)
  }
  const whereClause = and(...filters)

  const sortCol = sort === 'votes' ? post.voteCount : sort === 'comments' ? post.commentCount : post.createdAt
  // The id tiebreaker follows the same direction, or equal-value rows shift between pages.
  const orderFn = order === 'asc' ? asc : desc

  const [countResult] = await db
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(post)
    .where(whereClause)

  const rows = await db
    .select({
      ...feedbackSummaryFields,
      excerpt: post.excerpt,
      content: post.content,
      status: post.status,
      boardId: post.boardId,
      voteCount: post.voteCount,
      commentCount: post.commentCount,
      mergedCount: sql<number>`(SELECT count(*)::int FROM post p2 WHERE p2.merged_to = ${post.id})`,
      authorId: post.authorId,
      authorName: user.name,
      authorImage: user.image,
      authorIsAnonymous: user.isAnonymous,
      createdAt: post.createdAt,
      cursorKey: timestampCursorKey(post.createdAt),
    })
    .from(post)
    .leftJoin(user, eq(post.authorId, user.id))
    .where(whereClause)
    .orderBy(orderFn(sortCol), orderFn(post.id))
    .limit(ids?.length || pageSize)
    .offset(ids?.length ? 0 : offset)

  const targetLocale = normalizeLocale(locale)
  const cachedTranslations = await hydratePostTranslations(db, orgId, rows, targetLocale, translate)

  return {
    data: rows.map((r) => {
      const cached = cachedTranslations.get(r.id)
      return {
        id: r.id,
        slug: r.slug,
        title: r.title,
        excerpt: r.excerpt,
        status: r.status,
        visibility: normalizeFeedbackVisibility(r.visibility),
        boardId: r.boardId,
        voteCount: r.voteCount,
        commentCount: r.commentCount,
        mergedCount: r.mergedCount,
        hasVoted: false,
        author: { id: r.authorId, name: r.authorName, image: r.authorImage, isAnonymous: !!r.authorIsAnonymous },
        createdAt: r.createdAt.toISOString(),
        ...(targetLocale && cached
          ? {
              translation: {
                locale: targetLocale,
                sourceLocale: cached.sourceLocale,
                title: cached.payload.title,
                excerpt: cached.payload.excerpt ?? null,
              },
            }
          : {}),
      }
    }),
    pagination: { page, pageSize, total: countResult?.total ?? 0 },
  }
}

const ROADMAP_STATUSES = ['planned', 'in_progress', 'done'] as const
const PAGE_SIZE = 10

interface RoadmapColumn {
  data: PostListItem[]
  total: number
  nextCursor: string | null
}

type RoadmapResponse = Record<typeof ROADMAP_STATUSES[number], RoadmapColumn>


export async function getRoadmap(context: ContentReader, boardId?: string, viewerId?: string, localeInput?: string, translate?: ReadTranslateControl, isTeamMember = false) {
  const { db, orgId } = context
  // Matches the portal feed: guests see public only, signed-in customers see
  // public + their own private feedback, and active team members see all.
  const viewerScope = { userId: viewerId, isTeamMember }
  // Build board filter condition
  const boardCondition = boardId ? eq(post.boardId, boardId) : undefined

  // Query 1: UNION ALL — top 20 per status by votes
  const statusQueries = ROADMAP_STATUSES.map(status => {
    const conditions = postFilterConditions({ orgId, status: [status], viewerScope })
    if (boardCondition) conditions.push(boardCondition)

    return db
      .select({
        id: post.id,
        slug: post.slug,
        title: post.title,
        excerpt: post.excerpt,
        content: post.content,
        status: post.status,
        visibility: post.visibility,
        boardId: post.boardId,
        voteCount: post.voteCount,
        commentCount: post.commentCount,
        mergedCount: sql<number>`(SELECT count(*)::int FROM post p2 WHERE p2.merged_to = ${post.id})`,
        authorId: post.authorId,
        authorName: user.name,
        authorImage: user.image,
        authorIsAnonymous: user.isAnonymous,
        createdAt: post.createdAt,
        cursorKey: timestampCursorKey(post.createdAt),
      })
      .from(post)
      .leftJoin(user, eq(post.authorId, user.id))
      .where(and(...conditions))
      .orderBy(desc(post.createdAt), desc(post.id))
      .limit(PAGE_SIZE + 1)
  })

  // Query 2: counts per status
  const countConditions = postFilterConditions({ orgId, status: [...ROADMAP_STATUSES], viewerScope })
  if (boardCondition) countConditions.push(boardCondition)

  const [results, counts] = await Promise.all([
    Promise.all(statusQueries),
    db
      .select({
        status: post.status,
        count: sql<number>`count(*)::int`,
      })
      .from(post)
      .where(and(...countConditions))
      .groupBy(post.status),
  ])

  // Build count map
  const countMap = new Map(counts.map(c => [c.status, c.count]))

  // Batch query hasVoted & cached translations
  const allRows = results.flat()
  const targetLocale = normalizeLocale(localeInput)
  const [votedPostIds, cachedTranslations] = await Promise.all([
    viewerId && allRows.length > 0
      ? db
          .select({ postId: vote.postId })
          .from(vote)
          .where(and(
            eq(vote.userId, viewerId!),
            inArray(vote.postId, allRows.map(r => r.id)),
          ))
          .then(votes => new Set(votes.map(v => v.postId)))
      : Promise.resolve(new Set<string>()),
    hydratePostTranslations(db, orgId, allRows, targetLocale, translate),
  ])

  // Build response
  const response = {} as RoadmapResponse
  for (let i = 0; i < ROADMAP_STATUSES.length; i++) {
    const status = ROADMAP_STATUSES[i]!
    const rows = results[i]!
    const hasMore = rows.length > PAGE_SIZE
    const items = hasMore ? rows.slice(0, PAGE_SIZE) : rows

    const data: PostListItem[] = items.map((r) => {
      const cached = cachedTranslations.get(r.id)
      return {
        id: r.id,
        slug: r.slug,
        title: r.title,
        excerpt: r.excerpt,
        status: r.status,
        visibility: normalizeFeedbackVisibility(r.visibility),
        boardId: r.boardId,
        voteCount: r.voteCount,
        commentCount: r.commentCount,
        mergedCount: r.mergedCount,
        hasVoted: votedPostIds.has(r.id),
        author: { id: r.authorId, name: r.authorName, image: r.authorImage, isAnonymous: !!r.authorIsAnonymous },
        createdAt: r.createdAt.toISOString(),
        ...(targetLocale && cached
          ? {
              translation: {
                locale: targetLocale,
                sourceLocale: cached.sourceLocale,
                title: cached.payload.title,
                excerpt: cached.payload.excerpt ?? null,
              },
            }
          : {}),
      }
    })

    const lastItem = data[data.length - 1]
    const nextCursor = hasMore && lastItem
      ? encodeWebCursor({ s: items.at(-1)!.cursorKey, id: lastItem.id })
      : null

    response[status] = {
      data,
      total: countMap.get(status) ?? 0,
      nextCursor,
    }
  }

  return response
}
