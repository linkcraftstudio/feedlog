import { sql, eq, and, ne, isNull, or, type SQL } from 'drizzle-orm'
import { post, postEmbedding, postSearch, vote } from '../db/schemas'
import { user } from '../db/schemas/auth'
import { assertCanViewFeedback, normalizeFeedbackVisibility, type FeedbackViewer } from './feedback-visibility'
import type { FeedbackVisibility } from '../../shared/utils/feedback-visibility'

export type SimilarVisibilityScope =
  | { mode: 'public' }
  | { mode: 'all' }
  | { mode: 'author_or_public'; authorId: string }

interface SimilarSearchOptions {
  embeddingTimeoutMs?: number
  orgId: string
  excludePostId?: string
  limit?: number
  userId?: string // for hasVoted check
  visibilityScope?: SimilarVisibilityScope
}

export interface SimilarPost {
  id: string
  slug: string
  title: string
  excerpt: string | null
  status: string
  visibility: FeedbackVisibility
  voteCount: number
  commentCount: number
  hasVoted: boolean
  author: { id: string; name: string | null; image: string | null; isAnonymous: boolean }
}

function buildSimilarConditions(options: SimilarSearchOptions): SQL[] {
  const { orgId, excludePostId, visibilityScope = { mode: 'public' } } = options
  const conditions: SQL[] = [eq(post.orgId, orgId), isNull(post.mergedTo)]
  if (excludePostId) conditions.push(ne(post.id, excludePostId))
  if (visibilityScope.mode === 'public') {
    conditions.push(eq(post.visibility, 'public'))
  } else if (visibilityScope.mode === 'author_or_public') {
    conditions.push(or(eq(post.visibility, 'public'), eq(post.authorId, visibilityScope.authorId))!)
  }
  return conditions
}

export async function searchSimilarByText(text: string, options: SimilarSearchOptions): Promise<SimilarPost[]> {
  const plainText = stripMarkdown(text)
  if (isEmbeddingEnabled()) {
    try {
      const embedding = await generateEmbedding(plainText, options.embeddingTimeoutMs)
      const matches = await searchSimilarByEmbedding(embedding, options)
      // Feedback can exist before its derived vector index has been populated.
      if (matches.length) return matches
    } catch {
      // Keep search available when the embedding provider or vector query fails.
    }
  }
  return searchSimilarByTrgm(plainText, options)
}

// Search similar posts using pgvector cosine distance
export async function searchSimilarByEmbedding(
  embedding: number[],
  options: SimilarSearchOptions,
): Promise<SimilarPost[]> {
  const { limit = 3, userId } = options
  const db = useDB()
  const vectorStr = `[${embedding.join(',')}]`

  const conditions = buildSimilarConditions(options)

  const rows = await db
    .select({
      id: post.id,
      slug: post.slug,
      title: post.title,
      excerpt: post.excerpt,
      status: post.status,
      visibility: post.visibility,
      voteCount: post.voteCount,
      commentCount: post.commentCount,
      authorId: post.authorId,
      authorName: user.name,
      authorImage: user.image,
      authorIsAnonymous: user.isAnonymous,
    })
    .from(post)
    .innerJoin(postEmbedding, eq(post.id, postEmbedding.postId))
    .innerJoin(user, eq(post.authorId, user.id))
    .where(and(...conditions))
    .orderBy(sql`${postEmbedding.embedding} <=> ${vectorStr}::vector`)
    .limit(limit)

  return attachHasVoted(db, rows, userId)
}

// Search similar posts using pg_trgm text distance
export async function searchSimilarByTrgm(
  text: string,
  options: SimilarSearchOptions,
): Promise<SimilarPost[]> {
  const { limit = 3, userId } = options
  const db = useDB()

  const conditions = buildSimilarConditions(options)

  const rows = await db
    .select({
      id: post.id,
      slug: post.slug,
      title: post.title,
      excerpt: post.excerpt,
      status: post.status,
      visibility: post.visibility,
      voteCount: post.voteCount,
      commentCount: post.commentCount,
      authorId: post.authorId,
      authorName: user.name,
      authorImage: user.image,
      authorIsAnonymous: user.isAnonymous,
    })
    .from(post)
    .innerJoin(postSearch, eq(post.id, postSearch.postId))
    .innerJoin(user, eq(post.authorId, user.id))
    .where(and(...conditions))
    .orderBy(sql`${postSearch.searchText} <-> ${text}`)
    .limit(limit)

  return attachHasVoted(db, rows, userId)
}

// Search similar posts by existing post ID (uses stored embedding or fallback to trgm)
export async function searchSimilarByPostId(
  postId: string,
  options: Omit<SimilarSearchOptions, 'excludePostId'> & { viewer?: FeedbackViewer },
): Promise<SimilarPost[]> {
  const db = useDB()

  const [source] = await db.select({ id: post.id, visibility: post.visibility, authorId: post.authorId }).from(post)
    .where(and(eq(post.id, postId), eq(post.orgId, options.orgId))).limit(1)
  if (!source) throw createError({ statusCode: 404, message: 'Feedback not found' })
  assertCanViewFeedback(source, options.viewer ?? {}, () => createError({ statusCode: 404, message: 'Feedback not found' }))

  // Try embedding first
  if (isEmbeddingEnabled()) {
    const [emb] = await db
      .select({ embedding: postEmbedding.embedding })
      .from(postEmbedding)
      .where(eq(postEmbedding.postId, postId))
      .limit(1)

    if (emb) {
      return searchSimilarByEmbedding(emb.embedding, { ...options, excludePostId: postId })
    }
  }

  // Fallback to trgm
  const [search] = await db
    .select({ searchText: postSearch.searchText })
    .from(postSearch)
    .where(eq(postSearch.postId, postId))
    .limit(1)

  if (search) {
    return searchSimilarByTrgm(search.searchText, { ...options, excludePostId: postId })
  }

  return []
}

// Attach hasVoted flag to results
async function attachHasVoted(
  db: ReturnType<typeof useDB>,
  rows: {
    id: string; slug: string; title: string; excerpt: string | null
    status: string; visibility: string; voteCount: number; commentCount: number
    authorId: string; authorName: string | null; authorImage: string | null
    authorIsAnonymous: boolean | null
  }[],
  userId?: string,
): Promise<SimilarPost[]> {
  if (!userId || rows.length === 0) {
    return rows.map(r => ({
      id: r.id,
      slug: r.slug,
      title: r.title,
      excerpt: r.excerpt,
      status: r.status,
      visibility: normalizeFeedbackVisibility(r.visibility),
      voteCount: r.voteCount,
      commentCount: r.commentCount,
      hasVoted: false,
      author: { id: r.authorId, name: r.authorName, image: r.authorImage, isAnonymous: !!r.authorIsAnonymous },
    }))
  }

  const postIds = rows.map(r => r.id)
  const votes = await db
    .select({ postId: vote.postId })
    .from(vote)
    .where(and(
      eq(vote.userId, userId),
      sql`${vote.postId} IN ${postIds}`,
    ))

  const votedSet = new Set(votes.map(v => v.postId))

  return rows.map(r => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    excerpt: r.excerpt,
    status: r.status,
    visibility: normalizeFeedbackVisibility(r.visibility),
    voteCount: r.voteCount,
    commentCount: r.commentCount,
    hasVoted: votedSet.has(r.id),
    author: { id: r.authorId, name: r.authorName, image: r.authorImage, isAnonymous: !!r.authorIsAnonymous },
  }))
}
