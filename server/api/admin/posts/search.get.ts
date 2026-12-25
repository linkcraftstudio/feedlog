import { eq, and, desc, sql, inArray } from 'drizzle-orm'
import { post, postSearch, user } from '#layers/feedlog/server/db/schemas'
import { computeTranslationHash, fillStaticSamplePostTranslations, readCachedTranslations, translateWithCache } from '#layers/feedlog/server/lib/translation'
import { normalizeFeedbackVisibility } from '#layers/feedlog/server/utils/feedback-visibility'
import { resolveReadTranslationContext } from '#layers/feedlog/server/utils/read-translation'
import { normalizeLocale } from '#layers/feedlog/shared/constants/locales'
import { generateExcerpt } from '#layers/feedlog/shared/utils/markdown'

// GET /api/admin/posts/search — Admin feedback search, semantic within the active
// filters (no threshold → nearest-N, consistent with the similar-posts search), with a pg_trgm
// nearest-N fallback (post_search `<->`) when embeddings are unavailable. While a query
// is active this returns a flat top-N (no offset pagination; the sort dropdown is inert),
// mirroring the changelog list. Empty query → the caller uses /api/admin/posts instead.
const ADMIN_SEARCH_LIMIT = 50

export default defineEventHandler(async (event): Promise<PagePaginatedList<PostListItem>> => {
  const { orgId } = await requireOrgMember(event)

  const query = getQuery(event)
  const q = ((query.q as string | undefined) ?? '').trim()
  const filter = parsePostFilter(query, orgId)
  const locale = typeof query.locale === 'string' ? query.locale : undefined
  const targetLocale = normalizeLocale(locale)
  const translate = await resolveReadTranslationContext(event, orgId, locale, { public: false, isMember: true })

  const db = useDB()

  const flat = async (rows: Array<{
    id: string; slug: string; title: string; excerpt: string | null; status: string; visibility: string
    boardId: string | null; voteCount: number; commentCount: number; mergedCount: number
    authorId: string; authorName: string | null; authorImage: string | null
    authorIsAnonymous: boolean | null; createdAt: Date
  }>): Promise<PagePaginatedList<PostListItem>> => {
    let cachedTranslations = new Map<string, { sourceLocale: string | null; payload: { title?: string; excerpt?: string | null } }>()
    if (targetLocale && rows.length > 0) {
      const fullRows = await db
        .select({ id: post.id, title: post.title, content: post.content, excerpt: post.excerpt })
        .from(post)
        .where(and(eq(post.orgId, orgId), inArray(post.id, rows.map(r => r.id))))
      const hashes = new Map(fullRows.map(r => [r.id, computeTranslationHash({ title: r.title, content: r.content })]))
      cachedTranslations = translate.allowTranslate
        ? await translateWithCache({
            db,
            orgId,
            entityType: 'post',
            targetLocale,
            glossary: translate.glossary,
            context: 'Product feedback post',
            items: fullRows.map(r => ({
              id: r.id,
              sourceHash: hashes.get(r.id)!,
              fields: { title: r.title, content: r.content, ...(r.excerpt ? { excerpt: r.excerpt } : {}) },
              buildPayload: f => ({
                ...(f.title !== undefined ? { title: f.title } : {}),
                ...(f.content !== undefined ? { content: f.content } : {}),
                ...(f.content ? { excerpt: f.excerpt ?? generateExcerpt(f.content) } : {}),
              }),
            })),
          }).catch(() => new Map())
        : fillStaticSamplePostTranslations(
            await readCachedTranslations(db, 'post', fullRows.map(r => r.id), targetLocale, hashes).catch(() => new Map()),
            fullRows,
            targetLocale,
          )
    }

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
      pagination: { page: 1, pageSize: rows.length, total: rows.length },
    }
  }

  const embedding = q ? await embedQueryOrNull(q) : null

  if (q && embedding) {
    const rows = await searchPostsBySemantic(embedding, {
      filter,
      limit: ADMIN_SEARCH_LIMIT,
    })
    return flat(rows)
  }

  // Fallback (embeddings unavailable): pg_trgm nearest-N over post_search — whole-string
  // `<->` distance, no text threshold, WITHIN the active filters — matching
  // searchSimilarByTrgm. post_search is sync-maintained on post create/update.
  const whereClause = and(...postFilterConditions(filter))

  const rows = await db
    .select({
      id: post.id,
      slug: post.slug,
      title: post.title,
      excerpt: post.excerpt,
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
    })
    .from(post)
    .innerJoin(postSearch, eq(post.id, postSearch.postId))
    .leftJoin(user, eq(post.authorId, user.id))
    .where(whereClause)
    .orderBy(sql`${postSearch.searchText} <-> ${q}`, desc(post.id))
    .limit(ADMIN_SEARCH_LIMIT)

  return flat(rows)
})
