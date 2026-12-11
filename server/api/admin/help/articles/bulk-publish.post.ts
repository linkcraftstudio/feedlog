import { queueHelpIndex } from '#layers/feedlog/server/lib/help-search/jobs'
import { kickHelpIndex } from '#layers/feedlog/server/lib/help-search/runtime'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { helpArticle, helpArticleLocale, organization } from '#layers/feedlog/server/db/schemas'
import { bulkHelpArticleSchema } from '#layers/feedlog/shared/schemas/help'
import { normalizeLocale, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'

export default defineEventHandler(async (event) => {
  const { orgId } = await requireOrgPermission(event, { feedlog: ['moderate'] })
  const body = await readValidatedBody(event, bulkHelpArticleSchema.parse)

  const db = useDB()
  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const fallbackLoc = resolveMultilingual(org?.metadata).defaultLocale
  const queued: string[] = []
  const affected = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${orgId + ':help'}, 0))`)
    const changed = await tx
      .update(helpArticle)
      .set({ status: 'published', publishedAt: sql`coalesce(${helpArticle.publishedAt}, now())` })
      .where(and(
        eq(helpArticle.orgId, orgId),
        inArray(helpArticle.id, body.ids),
        ne(helpArticle.status, 'published'),
      ))
      .returning()

    for (const article of changed) {
      const publishedAtIso = (article.publishedAt ?? new Date()).toISOString()
      const existingRows = await tx
        .select()
        .from(helpArticleLocale)
        .where(eq(helpArticleLocale.articleId, article.id))

      const filledLocales: LocaleCode[] = []
      for (const row of existingRows) {
        const code = normalizeLocale(row.locale)
        if (!code || !row.title.trim() || !row.content.trim()) continue
        const tsv = buildHelpTsv(row.title, row.description, row.content)
        await tx.execute(sql`UPDATE help_article_locale SET
          published_title=${row.title},
          published_description=${row.description},
          published_content=${row.content},
          status='published',
          tsv=${tsv},
          published_at=coalesce(published_at, ${publishedAtIso}::timestamptz),
          updated_at=clock_timestamp()
          WHERE article_id=${article.id} AND locale=${code}`)
        filledLocales.push(code)
      }

      if (!filledLocales.length) {
        const tsv = buildHelpTsv(article.title, article.description, article.content)
        await tx.execute(sql`INSERT INTO help_article_locale(
            article_id,locale,title,description,content,published_title,published_description,published_content,
            status,tsv,published_at,updated_at
          ) VALUES(
            ${article.id},${fallbackLoc},${article.title},${article.description},${article.content},
            ${article.title},${article.description},${article.content},
            'published',${tsv},${publishedAtIso}::timestamptz,clock_timestamp()
          )
          ON CONFLICT(article_id,locale) DO UPDATE SET
            published_title=excluded.published_title,published_description=excluded.published_description,
            published_content=excluded.published_content,status='published',
            tsv=excluded.tsv,published_at=coalesce(help_article_locale.published_at,excluded.published_at),updated_at=clock_timestamp()`)
      }
      await queueHelpIndex(tx, article.id)
      queued.push(article.id)
    }
    return changed
  })
  for (const id of queued) kickHelpIndex(event, id)

  return { affected: affected.length, skipped: body.ids.length - affected.length }
})
