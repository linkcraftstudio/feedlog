import type { Pool } from 'pg'
import { embedHelpTexts, HELP_CANONICAL_EMBEDDING_MODEL } from '../help-search/embedding'
import { WEB_SOURCE_INDEX_VERSION } from './prepare'
import { fuseHelpResults } from '../help-search/vector-search'
import { splitHelpQuery } from '../../utils/help-search'

export interface WebPageHit { id: string; title: string; url: string; description: string | null; content: string }
interface WebChunkHit extends WebPageHit { ordinal: number; websiteId: string; language: string | null; heading: string }

interface WebSearchOptions {
  signal?: AbortSignal
  onSemanticFailure?: (query: string) => void
}

function webQueryTokens(query: string) {
  return splitHelpQuery(query).flatMap(token => {
    if (token.kind === 'latin') return [token.text]
    return Array.from({ length: Math.max(1, token.text.length - 1) }, (_, i) => token.text.slice(i, i + 2))
  }).slice(0, 20)
}

async function lexicalWebHits(pool: Pick<Pool, 'query'>, orgId: string, tokens: string[][]) {
  const hits = tokens.map((): WebChunkHit[] => [])
  const words = tokens.flat()
  if (!words.length) return hits
  const indexes = tokens.flatMap((group, index) => group.map(() => index))
  const { rows } = await pool.query<WebChunkHit & { query_index: number }>(`WITH tokens AS MATERIALIZED (
  -- Test each distinct token once per block. Keep duplicate occurrences for scoring.
  SELECT lower(token) AS token, array_agg(query_index) AS query_indexes
  FROM unnest($2::text[], $3::int[]) AS input(token, query_index)
  GROUP BY lower(token)
), pages AS MATERIALIZED (
  SELECT d.id, d.url, d.website_id AS "websiteId", d.metadata->>'language' AS language,
         d.metadata->>'title' AS title, d.metadata->>'summary' AS description,
         d.metadata->>'keywords' AS keywords
  FROM ai_training_web_page d
  JOIN ai_training_website s ON s.id = d.website_id AND s.org_id = d.org_id
  WHERE cardinality($2::text[]) > 0 AND d.org_id = $1 AND d.indexed_at IS NOT NULL AND s.ai_enabled
), blocks AS MATERIALIZED (
  SELECT dense_rank() OVER (
           ORDER BY d."websiteId", coalesce(nullif(lower(d.language), ''), d.id::text), k.heading, k.body
         ) AS duplicate_group,
         d.id, coalesce(d.title, d.url) AS title, d.url, d.description, k.body AS content,
         k.ordinal, d."websiteId", d.language, k.heading,
         lower(coalesce(d.title, '') || ' ' || coalesce(d.description, '') || ' ' ||
               coalesce(d.keywords, '') || ' ' || k.heading || ' ' || k.body) AS match_text
  FROM pages d
  JOIN content_chunk k ON k.content_id = d.id
  WHERE k.org_id = $1 AND k.content_type = 'web_page'
), candidates AS (
  SELECT query_index, id, ordinal, matches,
         row_number() OVER (
           PARTITION BY query_index, duplicate_group
           ORDER BY matches DESC, (url ~ '^https?://[^/?#]+/?$') DESC, id, ordinal
         ) AS duplicate_rank
  FROM blocks
  CROSS JOIN LATERAL (
    SELECT query_index, count(*) AS matches
    FROM tokens
    CROSS JOIN LATERAL unnest(query_indexes) AS q(query_index)
    WHERE strpos(match_text, token) > 0
    GROUP BY query_index
  ) score
), page_candidates AS (
  SELECT *, row_number() OVER (PARTITION BY query_index, id ORDER BY matches DESC, ordinal) AS page_rank
  FROM candidates
  WHERE duplicate_rank = 1
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY query_index ORDER BY matches DESC, id, ordinal) AS query_rank
  FROM page_candidates
  WHERE page_rank <= 3
)
SELECT r.query_index, b.id, b.title, b.url, b.description, b.content, b.ordinal,
       b."websiteId", b.language, b.heading
FROM ranked r
JOIN blocks b USING (id, ordinal)
WHERE r.query_rank <= 24
ORDER BY r.query_index, r.query_rank`, [orgId, words, indexes])
  for (const row of rows) hits[row.query_index]!.push(row)
  return hits
}

// Return one promise per query so a failed semantic lookup or an invalid query
// can be reported independently while all queries share the lexical scan.
export function searchWebPageQueries(pool: Pick<Pool, 'query'>, orgId: string, queries: string[], embed = embedHelpTexts, options: WebSearchOptions = {}) {
  options.signal?.throwIfAborted()
  const tokens = queries.map(webQueryTokens)
  const batch = lexicalWebHits(pool, orgId, tokens)
  return queries.map(async (query, index) => {
    let lexical: WebChunkHit[]
    try {
      lexical = (await batch)[index]!
    } catch (error) {
      options.signal?.throwIfAborted()
      // A PostgreSQL data exception (e.g. NUL in a token) can affect just one
      // member of the batch. Isolate it without retrying infrastructure failures.
      if (queries.length === 1 || !String((error as { code?: string })?.code).startsWith('22')) throw error
      lexical = (await lexicalWebHits(pool, orgId, [tokens[index]!]))[0]!
    }
    options.signal?.throwIfAborted()
    return rankWebPages(pool, orgId, query, lexical, embed, options)
  })
}

export async function searchWebPages(pool: Pick<Pool, 'query'>, orgId: string, query: string, embed = embedHelpTexts, options: WebSearchOptions = {}) {
  return searchWebPageQueries(pool, orgId, [query], embed, options)[0]!
}

async function rankWebPages(pool: Pick<Pool, 'query'>, orgId: string, query: string, lexical: WebChunkHit[], embed: typeof embedHelpTexts, options: WebSearchOptions) {
  const eligible = `FROM content_chunk k JOIN ai_training_web_page d ON d.id=k.content_id AND d.org_id=k.org_id
    JOIN ai_training_website s ON s.id=d.website_id AND s.org_id=d.org_id
    WHERE k.org_id=$1 AND k.content_type='web_page' AND d.indexed_at IS NOT NULL AND s.ai_enabled`
  const fields = `d.id,coalesce(d.metadata->>'title',d.url) AS title,d.url,d.metadata->>'summary' AS description,k.body AS content,k.ordinal,
    d.website_id AS "websiteId",d.metadata->>'language' AS language,k.heading`
  // Compare complete blocks, including heading context, code and link targets.
  // Unknown-language legacy pages stay independent until their next sync.
  // Deduplicate before LIMIT so shared blocks cannot crowd out unique evidence.
  const duplicateScope = `d.website_id,coalesce(nullif(lower(d.metadata->>'language'),''),d.id::text),k.heading,k.body`
  const representative = `(d.url ~ '^https?://[^/?#]+/?$') DESC,d.id,k.ordinal`
  let semantic: WebChunkHit[] = []
  const ready = await pool.query(`SELECT 1 ${eligible} AND regexp_replace(k.model, '^.*/', '')=$2 AND k.index_version=$3 LIMIT 1`, [orgId, HELP_CANONICAL_EMBEDDING_MODEL, WEB_SOURCE_INDEX_VERSION])
  if (ready.rows.length) {
    try {
      const [vector] = await embed([query], 2500)
      const result = await pool.query<WebChunkHit>(`WITH candidates AS (
        SELECT ${fields},k.embedding <=> $4::vector AS distance,
          row_number() OVER(PARTITION BY ${duplicateScope} ORDER BY k.embedding <=> $4::vector,${representative}) AS duplicate_rank
        ${eligible} AND regexp_replace(k.model, '^.*/', '')=$2 AND k.index_version=$3
      ), page_candidates AS (
        SELECT *,row_number() OVER(PARTITION BY id ORDER BY distance,ordinal) AS page_rank FROM candidates WHERE duplicate_rank=1
      ) SELECT * FROM page_candidates WHERE page_rank<=3 ORDER BY distance,id,ordinal LIMIT 24`, [orgId, HELP_CANONICAL_EMBEDDING_MODEL, WEB_SOURCE_INDEX_VERSION, JSON.stringify(vector)])
      semantic = result.rows
    } catch {
      options.signal?.throwIfAborted()
      options.onSemanticFailure?.(query)
    }
  }
  options.signal?.throwIfAborted()
  const pages = new Map<string, WebPageHit>()
  const blockKey = (row: WebChunkHit) => JSON.stringify([row.websiteId, row.language?.toLowerCase() || row.id, row.heading, row.content])
  for (const hit of fuseHelpResults(lexical, semantic, blockKey, 48)) {
    if (!pages.has(hit.id)) pages.set(hit.id, { id: hit.id, title: hit.title, url: hit.url, description: hit.description, content: hit.content })
  }
  return [...pages.values()].slice(0, 5)
}
