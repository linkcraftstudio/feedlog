import type { Pool } from 'pg'
import type { AgentPromptArticle } from './prompts/system'

// A prompt budget, not a claim that the first N articles are more useful.
export const HELP_CATALOG_PROMPT_BUDGET = 16000

export async function listHelpCatalog(
  pool: Pick<Pool, 'query'>,
  orgId: string,
  options: { offset?: number; limit?: number; budget?: number; preferredLocale?: string; defaultLocale?: string } = {},
) {
  const offset = options.offset ?? 0
  const limit = options.limit ?? 100
  const where = 'WHERE a.org_id=$1 AND a.ai_enabled AND c.ai_enabled'
  const baseFrom = `FROM help_article a JOIN help_collection c ON c.id=a.collection_id AND c.org_id=a.org_id`

  const preferred = options.preferredLocale?.trim() || ''
  const defaultLoc = options.defaultLocale?.trim() || ''

  const [count, page] = await Promise.all([
    pool.query<{ total: number }>(`SELECT count(*)::int AS total ${baseFrom} ${where}`, [orgId]),
    preferred || defaultLoc
      ? pool.query<AgentPromptArticle>(`SELECT a.id,
          coalesce(nullif(pref.published_title, ''), nullif(def.published_title, ''), a.title) AS title,
          left(coalesce(pref.published_description, def.published_description, a.description), 240) AS description,
          c.id AS "collectionId",
          coalesce(nullif(c.locales->$4->>'name', ''), nullif(c.locales->$5->>'name', ''), c.name) AS "collectionName"
        ${baseFrom}
        LEFT JOIN help_article_locale pref ON pref.article_id=a.id AND pref.locale=$4 AND pref.status='published'
        LEFT JOIN help_article_locale def ON def.article_id=a.id AND def.locale=$5 AND def.status='published'
        ${where}
        ORDER BY c.position,c.id,a.position,a.id LIMIT $2 OFFSET $3`, [orgId, limit, offset, preferred, defaultLoc])
      : pool.query<AgentPromptArticle>(`SELECT a.id,a.title,left(a.description,240) AS description,c.id AS "collectionId",c.name AS "collectionName"
        ${baseFrom} ${where} ORDER BY c.position,c.id,a.position,a.id LIMIT $2 OFFSET $3`, [orgId, limit, offset]),
  ])
  const total = count.rows[0]!.total
  const articles: AgentPromptArticle[] = []
  let size = 2
  for (const article of page.rows) {
    const bytes = JSON.stringify(article).length + 1
    if (options.budget !== undefined && size + bytes > options.budget) break
    articles.push(article); size += bytes
  }
  const nextOffset = offset + articles.length < total ? offset + articles.length : null
  return { articles, total, complete: offset === 0 && nextOffset === null, nextOffset }
}
