import { searchHelpVectors, fuseHelpResults } from '../../lib/help-search/vector-search'
import { withHelpPool } from '../../lib/help-search/runtime'
import { helpVectorsEnabled } from '../../lib/help-search/embedding'
import { buildBilingualHelpQuery } from '../../lib/help-search/query'
import { searchHelpProgressively } from '../../lib/help-search/progressive'
import { isBotUserAgent } from '../../lib/translation'
import { and, asc, eq, sql } from 'drizzle-orm'
import { helpArticle, helpArticleLocale, helpCollection, organization } from '#layers/feedlog/server/db/schemas'
import { resolveMultilingual, resolvePortalLocale } from '#layers/feedlog/shared/utils/multilingual'

const SEARCH_LIMIT = 6
// Keep weak semantic neighbors out of public article results. Keyword matches
// and Agent retrieval have separate relevance rules.
const MIN_SEMANTIC_SIMILARITY = 0.23
const RATE_LIMIT = { limit: 30, windowSeconds: 60 }

export default defineEventHandler(async (event) => {
  const orgId = await requireHelpCenterOrg(event)

  const params = getQuery(event)
  const input = params.q ?? ''
  if (params.translate !== undefined && params.translate !== '1') {
    throw createError({ statusCode: 400, message: 'Invalid translation retry' })
  }
  if (typeof input !== 'string' || input.trim().length > 200) {
    throw createError({ statusCode: 400, message: 'Search query must be at most 200 characters' })
  }
  const query = input.trim()
  const tokens = splitHelpQuery(query)
  const originalTsQuery = buildHelpTsQuery(tokens)
  if (!query) return { total: 0, data: [] }

  const ip = getRequestIP(event, { xForwardedFor: true }) || 'unknown'
  if (!await checkRateLimit(`help-search:${ip}`, RATE_LIMIT)) {
    throw createError({ statusCode: 429, message: 'Too many requests' })
  }

  const db = useDB()
  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const multilingual = resolveMultilingual(org?.metadata)
  const preferredLocale = resolvePortalLocale(multilingual, typeof params.locale === 'string' ? params.locale : undefined)

  const search = async (phrases?: string[]) => {
    if (!originalTsQuery && !phrases?.length) return []
    const tsQuery = phrases?.length ? buildBilingualHelpQuery(query, phrases) : originalTsQuery
    const prefColName = sql<string>`coalesce(nullif(${helpCollection.locales}->${preferredLocale}->>'name', ''), nullif(${helpCollection.locales}->${multilingual.defaultLocale}->>'name', ''), ${helpCollection.name})`
    return db
      .select({
        shortId: helpArticle.shortId,
        slug: helpArticle.slug,
        title: sql<string>`coalesce(nullif(pref.published_title, ''), ${helpArticle.title})`,
        description: sql<string | null>`coalesce(pref.published_description, ${helpArticle.description})`,
        content: sql<string>`coalesce(pref.published_content, ${helpArticle.content})`,
        collectionId: helpCollection.id,
        collectionName: prefColName,
        localized: sql<boolean>`pref.article_id IS NOT NULL`,
        total: sql<number>`cast(count(*) over () as int)`,
      })
      .from(helpArticle)
      .innerJoin(helpCollection, eq(helpArticle.collectionId, helpCollection.id))
      .leftJoin(
        sql`${helpArticleLocale} AS pref`,
        sql`pref.article_id = ${helpArticle.id} AND pref.locale = ${preferredLocale} AND pref.status = 'published'`,
      )
      .where(and(
        eq(helpArticle.orgId, orgId),
        eq(helpArticle.status, 'published'),
        eq(helpCollection.visible, true),
        eq(helpCollection.orgId, orgId),
        sql`(${helpArticle.tsv} @@ (${tsQuery}) OR (pref.tsv IS NOT NULL AND pref.tsv @@ (${tsQuery})))`,
      ))
      .orderBy(
        sql`greatest(
          case when ts_rank_cd('{0,0,0,1}', ${helpArticle.tsv}, (${tsQuery})) > 0 then 2
               when ts_rank_cd('{0,0,1,0}', ${helpArticle.tsv}, (${tsQuery})) > 0 then 1
               else 0 end,
          case when pref.tsv IS NOT NULL AND ts_rank_cd('{0,0,0,1}', pref.tsv, (${tsQuery})) > 0 then 2
               when pref.tsv IS NOT NULL AND ts_rank_cd('{0,0,1,0}', pref.tsv, (${tsQuery})) > 0 then 1
               else 0 end
        ) desc`,
        sql`greatest(
          coalesce(ts_rank_cd(${helpArticle.tsv}, (${tsQuery})), 0),
          coalesce(ts_rank_cd(pref.tsv, (${tsQuery})), 0)
        ) desc`,
        asc(helpArticle.id),
      )
      .limit(SEARCH_LIMIT)
  }

  const vectorPromise = helpVectorsEnabled()
    ? withHelpPool(event, pool => searchHelpVectors(pool, orgId, query, 'public', 12, undefined, preferredLocale)).catch(() => null)
    : Promise.resolve(null)
  const result = await searchHelpProgressively({ orgId, query, translate: params.translate === '1', search })
  const vectors = await vectorPromise
  const semantic = vectors?.filter(row => row.score >= MIN_SEMANTIC_SIMILARITY)
    .map(row => ({ ...row, total: 0 })) ?? []
  const rows = fuseHelpResults(result.rows, semantic, row => row.shortId, SEARCH_LIMIT)
  const highlightTokens = result.translatedQueries.length
    ? splitHelpQuery(result.translatedQueries.join(' ')) : tokens

  const searchMode = semantic.length ? 'hybrid' : result.searchMode
  const localizedCount = rows.filter(row => row.localized).length

  if (!isBotUserAgent(getHeader(event, 'user-agent'))) {
    publishDomainEvent(event, createDomainEvent({
      name: 'help.searched',
      orgId,
      userId: null,
      data: {
        locale: preferredLocale,
        resultCount: rows.length,
        searchMode,
        localizedCount,
      },
    }))
  }

  return {
    total: Math.max(result.rows[0]?.total ?? 0, rows.length),
    searchMode,
    canTranslate: !semantic.length && result.canTranslate,
    translatedQueries: result.translatedQueries,
    data: rows.map((row) => {
      const { excerpt, ranges } = buildHelpExcerpt(stripMarkdown(row.content), row.description, highlightTokens)
      return {
        shortId: row.shortId,
        slug: row.slug,
        title: row.title,
        titleRanges: helpHighlightRanges(row.title, highlightTokens),
        excerpt,
        excerptRanges: ranges,
        collection: { id: row.collectionId, name: row.collectionName },
      }
    }),
  }
})
