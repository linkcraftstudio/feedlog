import { embedHelpTexts } from '../help-search/embedding'
import { searchHelpVectors, fuseHelpResults } from '../help-search/vector-search'
import { PgDialect } from 'drizzle-orm/pg-core'
import { buildBilingualHelpQuery } from '../help-search/query'
import { searchHelpProgressively } from '../help-search/progressive'
import type { Pool } from 'pg'
import { z } from 'zod'
import { CJK_RANGE } from '../../../shared/constants/help'
import { resolvePortalModules } from '../../../shared/utils/portal-modules'
import { stripMarkdown } from '../../../shared/utils/markdown'
import { buildHelpExcerpt, buildHelpTsQuery, splitHelpQuery } from '../../utils/help-search'

const RESULTS_PER_QUERY = 3
const HAS_CJK = new RegExp(`[${CJK_RANGE}]`)

export const helpArticleSearchInput = z.object({
  queries: z.array(z.string().trim().min(1).max(100).describe(
    'A focused query in the customer’s language. Preserve product names and important constraints. For example, "report export" or "PDF format".',
  )).min(1).max(4).describe(
    'One to four short searches for the same customer question. Cover the core feature and important conditions with separate queries, or use alternative wording. For example, a question about downloading a report as PDF could use ["report export", "PDF format"]. Use one query when it is sufficient. Results from all queries are merged and deduplicated.',
  ),
}).strict()

export type HelpArticleSearchInput = z.infer<typeof helpArticleSearchInput>

export interface HelpArticleSearchResult {
  article_id: string
  slug: string
  customer_visible: boolean
  url: string | null
  title: string
  description: string | null
  excerpt: string
  matched_queries: string[]
  query_ranks: Record<string, number>
}

export const helpArticleSearchDescription = 'Search AI-enabled knowledge articles, including internal articles. Use one to four focused queries in the customer’s language, preserving product names and important constraints. When semantic search is enabled, multilingual vector candidates are combined with full-text results. Without a ready semantic index, keyword search remains available; use a few specific subject words or alternative wording when it returns no results. Each query returns up to three articles; results are interleaved and deduplicated, with at most twelve articles. matched_queries lists the searches that returned each article. A generic title does not make a body-matching candidate irrelevant. Excerpts are candidate evidence, not verified answers: read full articles matching the named feature or requested condition before concluding the documentation has no answer, verify ALL original question constraints, and follow relevant internal links.'

export interface KnowledgeSearchWarning { sourceType: 'help_article' | 'web_page'; query: string; stage: 'semantic' | 'lexical' | 'provider' }

export async function searchHelpArticles(
  pool: Pick<Pool, 'query'>,
  orgId: string,
  input: HelpArticleSearchInput,
  origin: string,
  embed = embedHelpTexts,
  signal?: AbortSignal,
  preferredLocale?: string,
) {
  signal?.throwIfAborted()
  const parsed = helpArticleSearchInput.parse(input)
  const { rows: [org] } = await pool.query('SELECT metadata FROM organization WHERE id=$1', [orgId])
  const publicEnabled = resolvePortalModules(org?.metadata).helpCenter
  const queries: string[] = []
  const seen = new Set<string>()
  for (const query of parsed.queries) {
    const normalized = query.replace(/\s+/g, ' ')
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    queries.push(normalized)
  }

  const warnings: KnowledgeSearchWarning[] = []
  const dialect = new PgDialect()
  const groups = await Promise.all(queries.map(async query => {
    type Row = {
      article_id: string
      title: string
      description: string | null
      content: string
      slug: string
      published: boolean
      localized_locale?: string | null
    }
    const run = async (english?: string[]) => {
      const built = buildHelpTsQuery(splitHelpQuery(query))
      const compiled = english?.length
        ? dialect.sqlToQuery(buildBilingualHelpQuery(query, english))
        : (HAS_CJK.test(query) || /[^\x20-\x7e]/.test(query)) && built
          ? dialect.sqlToQuery(built)
          : { sql: "plainto_tsquery('english',$1)", params: [query] }
      // Offset only generated placeholders; query values remain parameters.
      const expression = compiled.sql.replace(/\$(\d+)/g, (_, index: string) => `$${Number(index) + 1}`)
      const limitIndex = compiled.params.length + 2
      if (preferredLocale) {
        const localeParamIndex = limitIndex + 1
        const { rows } = await pool.query<Row>(`WITH matches AS (
          SELECT a.id AS article_id,
            coalesce(pref.published_title, a.title) AS title,
            coalesce(pref.published_description, a.description) AS description,
            coalesce(pref.published_content, a.content) AS content,
            a.short_id||'-'||a.slug AS slug,
            (a.status='published' AND c.visible) AS published,
            CASE WHEN pref.article_id IS NOT NULL THEN $${localeParamIndex} ELSE NULL END AS localized_locale,
            greatest(
              CASE WHEN a.tsv @@ (${expression}) THEN ts_rank_cd(a.tsv,(${expression})) ELSE 0 END,
              CASE WHEN l.tsv IS NOT NULL AND l.tsv @@ (${expression}) THEN ts_rank_cd(l.tsv,(${expression})) ELSE 0 END
            ) AS rank_score
          FROM help_article a
          JOIN help_collection c ON c.id=a.collection_id AND c.org_id=a.org_id
          LEFT JOIN help_article_locale pref ON pref.article_id=a.id AND pref.locale=$${localeParamIndex} AND pref.status='published'
          LEFT JOIN help_article_locale l ON l.article_id=a.id AND l.status='published'
          WHERE a.org_id=$1 AND a.ai_enabled AND c.ai_enabled
            AND (a.tsv @@ (${expression}) OR (l.tsv IS NOT NULL AND l.tsv @@ (${expression})))
        ), best_per_article AS (
          SELECT DISTINCT ON (article_id) * FROM matches ORDER BY article_id,rank_score DESC
        )
        SELECT article_id,title,description,content,slug,published,localized_locale FROM best_per_article
        ORDER BY rank_score DESC,article_id
        LIMIT $${limitIndex}`, [orgId, ...compiled.params, RESULTS_PER_QUERY, preferredLocale])
        return rows
      }
      const { rows } = await pool.query<Row>(`SELECT a.id AS article_id,a.title,a.description,a.content,a.short_id||'-'||a.slug AS slug,(a.status='published' AND c.visible) AS published
        FROM help_article a
        JOIN help_collection c ON c.id=a.collection_id AND c.org_id=a.org_id
        WHERE a.org_id=$1 AND a.ai_enabled AND c.ai_enabled
          AND a.tsv @@ (${expression})
        ORDER BY ts_rank_cd(a.tsv,(${expression})) DESC,a.id
        LIMIT $${limitIndex}`, [orgId, ...compiled.params, RESULTS_PER_QUERY])
      if (!rows.length && !english?.length && !HAS_CJK.test(query)) {
        // A bounded candidate fallback for Agent full-text lookup, not public
        // search. Require multiple distinct lexemes; the Agent must read and
        // verify the original conditions before using a partial match.
        const relaxed = await pool.query<Row>(`WITH terms AS (
          SELECT t, plainto_tsquery('english',t) AS q
          FROM unnest(tsvector_to_array(to_tsvector('english',$2::text))) AS t
        )
        SELECT a.id AS article_id,a.title,a.description,a.content,a.short_id||'-'||a.slug AS slug,(a.status='published' AND c.visible) AS published
        FROM help_article a
        JOIN help_collection c ON c.id=a.collection_id AND c.org_id=a.org_id
        CROSS JOIN LATERAL (
          SELECT count(*) AS matched, sum(ts_rank_cd(a.tsv,terms.q)) AS rank
          FROM terms WHERE a.tsv @@ terms.q
        ) AS hits
        WHERE a.org_id=$1 AND a.ai_enabled AND c.ai_enabled
          AND a.tsv @@ (SELECT string_agg(q::text,' | ')::tsquery FROM terms)
          AND (SELECT count(*) FROM terms)>=3 AND hits.matched>=2
        ORDER BY hits.matched DESC,hits.rank DESC,a.id
        LIMIT $3`, [orgId, query, RESULTS_PER_QUERY])
        return relaxed.rows
      }
      return rows
    }
    const [vectors, lexical] = await Promise.allSettled([
      searchHelpVectors(pool, orgId, query, 'agent', 12, embed, preferredLocale),
      searchHelpProgressively({ orgId, query, translate: true, search: run }),
    ])
    signal?.throwIfAborted()
    if (vectors.status === 'rejected') warnings.push({ sourceType: 'help_article', query, stage: 'semantic' })
    if (lexical.status === 'rejected') warnings.push({ sourceType: 'help_article', query, stage: 'lexical' })
    const semantic = (vectors.status === 'fulfilled' ? vectors.value : []).map(row => ({
      article_id: row.articleId,
      title: row.title,
      description: row.description,
      content: row.content,
      slug: `${row.shortId}-${row.slug}`,
      published: row.published,
      localized_locale: preferredLocale && row.locale === preferredLocale ? preferredLocale : null,
    }))
    const result = lexical.status === 'fulfilled' ? lexical.value : { rows: [] as Row[], translatedQueries: [] as string[] }
    // Preserve exact English lexical winners and each query's original rank.
    return { rows: fuseHelpResults(result.rows, semantic, row => row.article_id, RESULTS_PER_QUERY, !HAS_CJK.test(query)), excerptTokens: splitHelpQuery([query, ...result.translatedQueries].join(' ')), failed: lexical.status === 'rejected' && !semantic.length }

  }))

  const articles = new Map<string, HelpArticleSearchResult>()
  // Interleave by rank so a broad query cannot occupy all leading positions.
  for (let rank = 0; rank < RESULTS_PER_QUERY; rank++) {
    for (const [index, group] of groups.entries()) {
      const row = group.rows[rank]
      if (!row) continue
      const query = queries[index]!
      const existing = articles.get(row.article_id)
      if (existing) {
        existing.matched_queries.push(query)
        existing.query_ranks[query] = rank
      } else {
        const { content, published, localized_locale, ...article } = row
        const { excerpt } = buildHelpExcerpt(stripMarkdown(content), row.description, group.excerptTokens, { bestMatch: true })
        const pathPrefix = localized_locale && localized_locale !== 'en' ? `/${localized_locale}/help/${article.slug}` : `/help/${article.slug}`
        articles.set(row.article_id, { ...article, excerpt, matched_queries: [query], query_ranks: { [query]: rank }, customer_visible: publicEnabled && published, url: publicEnabled && published ? new URL(pathPrefix, origin).href : null })
      }
    }
  }
  return { articles: [...articles.values()], warnings, failedQueries: queries.filter((_, index) => groups[index]!.failed) }
}
