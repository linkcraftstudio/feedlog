import { cursorPage, literalSubstring, type CursorPageInput } from './query-pagination'
import { helpIndexError, helpIndexStatus } from '../lib/help-search/management'
import { helpVectorsEnabled } from '../lib/help-search/embedding'
import { kickHelpIndex } from '../lib/help-search/runtime'
import { queueHelpIndex, ensureHelpIndex, pauseHelpIndex, deleteHelpIndex } from '../lib/help-search/jobs'
import { and, eq, ilike, or, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { helpArticle, helpArticleLocale, helpCollection, organization } from '../db/schemas'
import {
  createHelpArticleSchema,
  createHelpCollectionSchema,
  updateHelpArticleSchema,
  updateHelpCollectionSchema,
} from '../../shared/schemas/help'
import { DEFAULT_LOCALE, normalizeLocale, type LocaleCode } from '../../shared/constants/locales'
import { resolveMultilingual } from '../../shared/utils/multilingual'
import { resolvePortalModules } from '../../shared/utils/portal-modules'
import { buildHelpTsv, withHelpShortId, generateHelpSlug } from '../utils/help'
import { contentError, requireModerator, type ContentReader, type ContentContext } from './content-context'

async function lockHelpContent(context: ContentContext) {
  // Collection deletion and article movement must acquire locks in the same order.
  await context.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.orgId + ':help'}, 0))`)
}

function sanitizeCollectionLocales(
  raw: Record<string, { name?: string; description?: string | null }> | undefined,
): Record<string, { name?: string; description?: string | null }> {
  if (!raw) return {}
  const out: Record<string, { name?: string; description?: string | null }> = {}
  for (const [key, val] of Object.entries(raw)) {
    const code = normalizeLocale(key)
    if (!code) continue
    const name = val.name?.trim()
    const description = val.description === null ? null : val.description?.trim()
    if (name || description !== undefined) {
      out[code] = {
        ...(name ? { name } : {}),
        ...(description !== undefined ? { description: description || null } : {}),
      }
    }
  }
  return out
}

async function resolveOrgMultilingualConfig(context: ContentReader) {
  const [org] = await context.db
    .select({ metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, context.orgId))
    .limit(1)
  return resolveMultilingual(org?.metadata)
}

export async function helpCollectionRecord(context: ContentReader, id: string) {
  const [record] = await context.db.select().from(helpCollection).where(and(eq(helpCollection.id, id), eq(helpCollection.orgId, context.orgId))).for('share')
  if (!record) throw contentError(404, 'Collection not found')
  return record
}

export async function createCollection(context: ContentContext, body: z.infer<typeof createHelpCollectionSchema>) {
  requireModerator(context)
  await lockHelpContent(context)
  const input = createHelpCollectionSchema.parse(body)
  const [last] = await context.db.select({ position: sql<number>`coalesce(max(${helpCollection.position}), -1)::int` }).from(helpCollection).where(eq(helpCollection.orgId, context.orgId))
  const [record] = await context.db.insert(helpCollection).values({
    ...input,
    locales: sanitizeCollectionLocales(input.locales),
    orgId: context.orgId,
    position: (last?.position ?? -1) + 1,
  }).returning()
  return { ...record!, articleCount: 0, articles: [] }
}

export async function updateCollection(context: ContentContext, id: string, body: z.infer<typeof updateHelpCollectionSchema>) {
  requireModerator(context)
  await lockHelpContent(context)
  const input = updateHelpCollectionSchema.parse(body)
  if (!Object.values(input).some(value => value !== undefined)) throw contentError(400, 'No fields to update')
  const updates: Partial<typeof helpCollection.$inferInsert> = { ...input }
  if (input.locales !== undefined) {
    updates.locales = sanitizeCollectionLocales(input.locales)
  }
  const [record] = await context.db.update(helpCollection).set(updates).where(and(eq(helpCollection.id, id), eq(helpCollection.orgId, context.orgId))).returning()
  if (!record) throw contentError(404, 'Collection not found')
  const articles = await context.db.select({
    id: helpArticle.id,
    title: helpArticle.title,
    status: helpArticle.status,
    shortId: helpArticle.shortId,
    slug: helpArticle.slug,
    position: helpArticle.position,
    aiEnabled: helpArticle.aiEnabled,
    indexError: helpIndexError(),
    indexStatus: helpIndexStatus(),
    updatedAt: helpArticle.updatedAt,
  }).from(helpArticle).where(and(eq(helpArticle.collectionId, id), eq(helpArticle.orgId, context.orgId))).orderBy(helpArticle.position, helpArticle.id)
  return { ...record, articleCount: articles.length, articles }
}

export async function deleteCollection(context: ContentContext, id: string) {
  requireModerator(context)
  await lockHelpContent(context)
  const [deleted] = await context.db.delete(helpCollection).where(and(eq(helpCollection.id, id), eq(helpCollection.orgId, context.orgId))).returning()
  if (!deleted) throw contentError(404, 'Collection not found')
  const articles = await context.db.delete(helpArticle).where(and(eq(helpArticle.collectionId, id), eq(helpArticle.orgId, context.orgId))).returning({ id: helpArticle.id })
  for (const article of articles) await deleteHelpIndex(context.db, article.id)
}

export async function articleRecord(context: ContentReader, id: string, view: 'management' | 'public' = 'management', lock = false, by: 'id' | 'shortId' = 'id') {
  const query = context.db.select({
    ...articleSummaryFields,
    content: helpArticle.content,
    ...(view === 'management' ? { indexError: helpIndexError(), indexStatus: helpIndexStatus() } : {}),
  }).from(helpArticle).where(and(eq(by === 'id' ? helpArticle.id : helpArticle.shortId, id), eq(helpArticle.orgId, context.orgId)))
  const [record] = await (lock ? query.for('update') : query)
  if (!record) throw contentError(404, 'Article not found')
  const collection = await helpCollectionRecord(context, record.collectionId)
  const [org] = await context.db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, context.orgId))
  const visible = record.status === 'published' && collection.visible && resolvePortalModules(org?.metadata).helpCenter
  if (view === 'public' && !visible) throw contentError(404, 'Article is not publicly available')
  return { ...record, collection: { id: collection.id, name: collection.name, visible: collection.visible, locales: collection.locales } }
}

async function articlePosition(context: ContentContext, collectionId: string) {
  const [last] = await context.db.select({ position: sql<number>`coalesce(max(${helpArticle.position}), -1)::int` }).from(helpArticle).where(and(eq(helpArticle.collectionId, collectionId), eq(helpArticle.orgId, context.orgId)))
  return (last?.position ?? -1) + 1
}

async function upsertArticleLocaleDraft(
  db: Pick<ContentContext['db'], 'execute'>,
  input: {
    articleId: string
    locale: LocaleCode
    title: string
    description: string | null
    content: string
    publishNow: boolean
    publishedAt: Date | null
  },
) {
  const tsv = buildHelpTsv(input.title, input.description, input.content)
  const publishedAtIso = input.publishNow ? (input.publishedAt ?? new Date()).toISOString() : null
  await db.execute(sql`INSERT INTO help_article_locale(
      article_id,locale,title,description,content,published_title,published_description,published_content,
      status,tsv,published_at,updated_at
    ) VALUES(
      ${input.articleId},${input.locale},${input.title},${input.description},${input.content},
      ${input.publishNow ? input.title : null},${input.publishNow ? input.description : null},${input.publishNow ? input.content : null},
      ${input.publishNow ? 'published' : 'draft'},${tsv},
      ${publishedAtIso}::timestamptz,clock_timestamp()
    )
    ON CONFLICT(article_id,locale) DO UPDATE SET
      title=excluded.title,
      description=excluded.description,
      content=excluded.content,
      published_title=CASE WHEN ${input.publishNow} THEN excluded.title ELSE help_article_locale.published_title END,
      published_description=CASE WHEN ${input.publishNow} THEN excluded.description ELSE help_article_locale.published_description END,
      published_content=CASE WHEN ${input.publishNow} THEN excluded.content ELSE help_article_locale.published_content END,
      status=CASE WHEN ${input.publishNow} THEN 'published' ELSE help_article_locale.status END,
      tsv=CASE WHEN ${input.publishNow} OR help_article_locale.status <> 'published' THEN excluded.tsv ELSE help_article_locale.tsv END,
      published_at=CASE WHEN ${input.publishNow} THEN coalesce(help_article_locale.published_at, ${publishedAtIso}::timestamptz) ELSE help_article_locale.published_at END,
      updated_at=clock_timestamp()`)
}

function pickPrimaryLocaleEntry<T extends { title: string; content: string }>(
  entries: Map<LocaleCode, T>,
  preferred: Array<LocaleCode | null | undefined>,
): [LocaleCode, T] | null {
  for (const loc of preferred) {
    if (!loc) continue
    const found = entries.get(loc)
    if (found && found.title.trim() && found.content.trim()) return [loc, found]
  }
  for (const [loc, val] of entries.entries()) {
    if (val.title.trim() && val.content.trim()) return [loc, val]
  }
  return null
}

export async function createArticle(context: ContentContext, body: z.infer<typeof createHelpArticleSchema>) {
  requireModerator(context)
  await lockHelpContent(context)
  const input = createHelpArticleSchema.parse(body)
  await helpCollectionRecord(context, input.collectionId)
  const position = await articlePosition(context, input.collectionId)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const initialLocale = multilingual.defaultLocale
  const publishedAt = input.publish ? new Date() : null

  const localeEntries = new Map<LocaleCode, { title: string; description: string | null; content: string }>()
  if (input.locales) {
    for (const [rawCode, val] of Object.entries(input.locales)) {
      const code = normalizeLocale(rawCode)
      if (!code || !val) continue
      if (val.title.trim() && val.content.trim()) {
        localeEntries.set(code, {
          title: val.title.trim(),
          description: val.description?.trim() ? val.description.trim() : null,
          content: val.content,
        })
      }
    }
  }
  if (input.locales === undefined && input.title.trim() && input.content.trim()) {
    localeEntries.set(initialLocale, {
      title: input.title.trim(),
      description: input.description?.trim() ? input.description.trim() : null,
      content: input.content,
    })
  }

  if (!localeEntries.size) throw contentError(400, 'At least one filled language is required')
  const primary = pickPrimaryLocaleEntry(localeEntries, [multilingual.defaultLocale, initialLocale])
  const primaryTitle = primary?.[1].title ?? input.title
  const primaryDesc = primary ? primary[1].description : (input.description ?? null)
  const primaryContent = primary?.[1].content ?? input.content

  const record = await withHelpShortId(shortId => context.db.transaction(async savepoint => {
    const [created] = await savepoint.insert(helpArticle).values({
      orgId: context.orgId,
      collectionId: input.collectionId,
      shortId,
      slug: generateHelpSlug(primaryTitle),
      status: input.publish ? 'published' : 'draft',
      title: primaryTitle,
      description: primaryDesc,
      content: primaryContent,
      aiEnabled: input.aiEnabled,
      tsv: buildHelpTsv(primaryTitle, primaryDesc, primaryContent),
      position,
      publishedAt,
    }).returning()

    for (const [loc, entry] of localeEntries.entries()) {
      await upsertArticleLocaleDraft(savepoint, {
        articleId: created!.id,
        locale: loc,
        title: entry.title,
        description: entry.description,
        content: entry.content,
        publishNow: input.publish,
        publishedAt,
      })
      if (input.publish) {
        await queueHelpIndex(savepoint, created!.id)
      }
    }
    return created!
  }))

  if (input.publish) {
    context.afterCommit.push(() => kickHelpIndex(context.event, record.id))
  }
  return articleRecord(context, record.id)
}

export async function updateArticle(context: ContentContext, id: string, body: z.infer<typeof updateHelpArticleSchema>) {
  requireModerator(context)
  await lockHelpContent(context)
  const input = updateHelpArticleSchema.parse(body)
  if (!Object.values(input).some(value => value !== undefined)) throw contentError(400, 'No fields to update')
  const existing = await articleRecord(context, id, 'management', true)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const fallbackLocale = multilingual.defaultLocale ?? DEFAULT_LOCALE

  const existingRows = await context.db
    .select()
    .from(helpArticleLocale)
    .where(eq(helpArticleLocale.articleId, id))

  const mergedEntries = new Map<LocaleCode, { title: string; description: string | null; content: string }>()
  for (const row of existingRows) {
    const code = normalizeLocale(row.locale)
    if (!code) continue
    mergedEntries.set(code, {
      title: row.title,
      description: row.description,
      content: row.content,
    })
  }
  if (!existingRows.length && input.locales === undefined && existing.title.trim() && existing.content.trim()) {
    mergedEntries.set(fallbackLocale, {
      title: existing.title,
      description: existing.description,
      content: existing.content,
    })
  }

  const clearedLocales = new Set<LocaleCode>()
  const touchedLocales = new Set<LocaleCode>()
  if (input.locales) {
    for (const [rawCode, val] of Object.entries(input.locales)) {
      const code = normalizeLocale(rawCode)
      if (!code || !val) continue
      touchedLocales.add(code)
      if (val.title.trim() && val.content.trim()) {
        mergedEntries.set(code, {
          title: val.title.trim(),
          description: val.description?.trim() ? val.description.trim() : null,
          content: val.content,
        })
      } else {
        mergedEntries.delete(code)
        clearedLocales.add(code)
      }
    }
  } else if (input.title !== undefined || input.description !== undefined || input.content !== undefined) {
    const prev = mergedEntries.get(fallbackLocale)
    const nextTitle = input.title ?? prev?.title ?? existing.title
    const nextDesc = input.description === undefined ? (prev?.description ?? existing.description) : input.description
    const nextContent = input.content ?? prev?.content ?? existing.content
    mergedEntries.set(fallbackLocale, { title: nextTitle, description: nextDesc, content: nextContent })
    touchedLocales.add(fallbackLocale)
  }

  const nextStatus = (input.status ?? (input.publish === true ? 'published' : existing.status)) as 'draft' | 'published' | 'archived'
  const isUnpublishing = input.status === 'archived'
  const isPublishing = !isUnpublishing && (input.publish === true || input.status === 'published' || (input.locales === undefined && existing.status === 'published' && touchedLocales.size > 0))
  const isSavingDraftOnPublished = !isUnpublishing && !isPublishing && existing.status === 'published'

  if (isUnpublishing && existing.status !== 'published') {
    throw contentError(409, 'Only a published article can be unpublished')
  }

  const primary = pickPrimaryLocaleEntry(mergedEntries, [fallbackLocale])
  if (isPublishing && !primary) {
    throw contentError(400, 'Title and content are required to publish')
  }

  const primaryTitle = primary?.[1].title ?? input.title ?? existing.title
  const primaryDesc = primary ? primary[1].description : (input.description === undefined ? existing.description : input.description)
  const primaryContent = primary?.[1].content ?? input.content ?? existing.content
  const publishedAt = isPublishing ? (existing.publishedAt ?? new Date()) : existing.publishedAt

  const updates: Omit<Partial<typeof helpArticle.$inferInsert>, 'tsv'> & { tsv?: ReturnType<typeof buildHelpTsv> } = {
    ...(input.collectionId !== undefined ? { collectionId: input.collectionId } : {}),
    ...(input.aiEnabled !== undefined ? { aiEnabled: input.aiEnabled } : {}),
    updatedAt: new Date(),
  }

  if (input.collectionId && input.collectionId !== existing.collectionId) {
    await helpCollectionRecord(context, input.collectionId)
    updates.position = await articlePosition(context, input.collectionId)
  }

  if (!isSavingDraftOnPublished) {
    updates.title = primaryTitle
    updates.description = primaryDesc
    updates.content = primaryContent
    updates.tsv = buildHelpTsv(primaryTitle, primaryDesc, primaryContent)
    if (primaryTitle !== existing.title) updates.slug = generateHelpSlug(primaryTitle)
  }

  if (isPublishing) {
    updates.status = 'published'
    updates.publishedAt = publishedAt
  } else if (isUnpublishing) {
    updates.status = 'archived'
  } else if (existing.status === 'archived' && touchedLocales.size > 0) {
    updates.status = 'draft'
  }

  await context.db.update(helpArticle).set(updates).where(and(eq(helpArticle.id, id), eq(helpArticle.orgId, context.orgId)))

  let queuedIndex = false

  if (isUnpublishing) {
    await context.db.update(helpArticleLocale).set({
      status: 'archived',
      publishedTitle: null,
      publishedDescription: null,
      publishedContent: null,
      updatedAt: new Date(),
    }).where(eq(helpArticleLocale.articleId, id))
    await pauseHelpIndex(context.db, id)
  } else if (isPublishing) {
    for (const loc of clearedLocales) {
      await context.db.delete(helpArticleLocale).where(and(eq(helpArticleLocale.articleId, id), eq(helpArticleLocale.locale, loc)))
    }
    const publishedLocales: LocaleCode[] = []
    for (const [loc, entry] of mergedEntries.entries()) {
      if (!entry.title.trim() || !entry.content.trim()) {
        await context.db.delete(helpArticleLocale).where(and(eq(helpArticleLocale.articleId, id), eq(helpArticleLocale.locale, loc)))
        continue
      }
      await upsertArticleLocaleDraft(context.db, {
        articleId: id,
        locale: loc,
        title: entry.title,
        description: entry.description,
        content: entry.content,
        publishNow: true,
        publishedAt,
      })
      publishedLocales.push(loc)
    }
    if (publishedLocales.length) {
      await queueHelpIndex(context.db, id)
      queuedIndex = true
    } else if (helpVectorsEnabled()) {
      queuedIndex = await ensureHelpIndex(context.db, id)
    }
  } else {
    // Draft save (either on draft/archived article, or saving unpublished draft edits on a published article)
    for (const loc of clearedLocales) {
      if (isSavingDraftOnPublished) {
        await context.db.update(helpArticleLocale).set({
          title: '',
          description: null,
          content: '',
          updatedAt: new Date(),
        }).where(and(eq(helpArticleLocale.articleId, id), eq(helpArticleLocale.locale, loc)))
      } else {
        await context.db.delete(helpArticleLocale).where(and(eq(helpArticleLocale.articleId, id), eq(helpArticleLocale.locale, loc)))
      }
    }
    const localesToSave = touchedLocales.size > 0
      ? [...touchedLocales].filter(loc => mergedEntries.has(loc))
      : [...mergedEntries.keys()]
    for (const loc of localesToSave) {
      const entry = mergedEntries.get(loc)
      if (!entry) continue
      await upsertArticleLocaleDraft(context.db, {
        articleId: id,
        locale: loc,
        title: entry.title,
        description: entry.description,
        content: entry.content,
        publishNow: false,
        publishedAt: null,
      })
    }
    // Keep helpArticle.status !== 'published' paused
    if (nextStatus !== 'published') {
      await pauseHelpIndex(context.db, id)
    }
  }

  if (queuedIndex) context.afterCommit.push(() => kickHelpIndex(context.event, id))
  return articleRecord(context, id)
}

export async function deleteArticle(context: ContentContext, id: string) {
  requireModerator(context)
  await lockHelpContent(context)
  const [record] = await context.db.delete(helpArticle).where(and(eq(helpArticle.id, id), eq(helpArticle.orgId, context.orgId))).returning({ id: helpArticle.id })
  if (!record) throw contentError(404, 'Article not found')
  await deleteHelpIndex(context.db, id)
  return { id, deleted: true }
}

export async function getArticleLocales(context: ContentReader, articleId: string) {
  const base = await articleRecord(context, articleId, 'management')
  const multilingual = await resolveOrgMultilingualConfig(context)
  const rows = await context.db
    .select()
    .from(helpArticleLocale)
    .where(eq(helpArticleLocale.articleId, articleId))

  const byLocale = new Map(rows.map(r => [r.locale, r]))
  const locales = [...new Set<string>([...multilingual.supportedLocales, ...rows.map(r => r.locale)])]
  return {
    articleId: base.id,
    supportedLocales: multilingual.supportedLocales,
    locales: locales.map((code) => {
      const row = byLocale.get(code)
      return {
        locale: code,
        title: row?.title ?? (code === multilingual.defaultLocale && !rows.length ? base.title : ''),
        description: row ? row.description : (code === multilingual.defaultLocale && !rows.length ? base.description : null),
        content: row?.content ?? (code === multilingual.defaultLocale && !rows.length ? base.content : ''),
        publishedTitle: row?.publishedTitle ?? null,
        publishedDescription: row?.publishedDescription ?? null,
        publishedContent: row?.publishedContent ?? null,
        status: row?.status ?? 'draft',
        publishedAt: row?.publishedAt?.toISOString() ?? null,
        updatedAt: row?.updatedAt?.toISOString() ?? base.updatedAt.toISOString(),
      }
    }),
  }
}

export const collectionFields = {
  id: helpCollection.id,
  orgId: helpCollection.orgId,
  name: helpCollection.name,
  description: helpCollection.description,
  locales: helpCollection.locales,
  icon: helpCollection.icon,
  visible: helpCollection.visible,
  position: helpCollection.position,
}

export const articleSummaryFields = {
  id: helpArticle.id,
  orgId: helpArticle.orgId,
  collectionId: helpArticle.collectionId,
  shortId: helpArticle.shortId,
  slug: helpArticle.slug,
  status: helpArticle.status,
  title: helpArticle.title,
  description: helpArticle.description,
  aiEnabled: helpArticle.aiEnabled,
  position: helpArticle.position,
  publishedAt: helpArticle.publishedAt,
  createdAt: helpArticle.createdAt,
  updatedAt: helpArticle.updatedAt,
}

export function articleConditions(orgId: string, input: { status?: string; collectionId?: string; aiEnabled?: boolean; query?: string } = {}) {
  return [
    eq(helpArticle.orgId, orgId),
    input.status ? eq(helpArticle.status, input.status as 'draft' | 'published' | 'archived') : undefined,
    input.collectionId ? eq(helpArticle.collectionId, input.collectionId) : undefined,
    input.aiEnabled === undefined ? undefined : eq(helpArticle.aiEnabled, input.aiEnabled),
    input.query ? or(ilike(helpArticle.title, literalSubstring(input.query)), ilike(helpArticle.content, literalSubstring(input.query))) : undefined,
  ]
}

export async function listCollections(context: ContentReader, input: CursorPageInput & { visible?: boolean }) {
  const page = await cursorPage(input, { kind: 'collections', organizationId: context.orgId, filter: { visible: input.visible }, sort: 'position', ascending: true }, helpCollection.position, helpCollection.id, true, true)
  const rows = await context.db.select({ ...collectionFields, articleCount: sql<number>`count(${helpArticle.id})::int`, cursorKey: helpCollection.position })
    .from(helpCollection).leftJoin(helpArticle, and(eq(helpArticle.collectionId, helpCollection.id), eq(helpArticle.orgId, context.orgId)))
    .where(and(eq(helpCollection.orgId, context.orgId), input.visible === undefined ? undefined : eq(helpCollection.visible, input.visible), page.after))
    .groupBy(helpCollection.id).orderBy(...page.orderBy).limit(input.limit + 1)
  return page.finish(rows)
}

export async function listArticles(context: ContentReader, input: CursorPageInput & { query?: string; collectionId?: string; status?: string; aiEnabled?: boolean; sort?: 'created_desc' | 'created_asc' | 'updated_desc' }) {
  const filter = { query: input.query, collection_id: input.collectionId, status: input.status, ai_enabled: input.aiEnabled, sort: input.sort }
  const page = await cursorPage(input, { kind: 'articles', organizationId: context.orgId, filter, sort: input.sort === 'updated_desc' ? 'updated_at' : 'created_at', ascending: input.sort === 'created_asc' }, input.sort === 'updated_desc' ? helpArticle.updatedAt : helpArticle.createdAt, helpArticle.id, input.sort === 'created_asc')
  const rows = await context.db.select({ ...articleSummaryFields, cursorKey: page.cursorKey }).from(helpArticle)
    .where(and(...articleConditions(context.orgId, input), page.after)).orderBy(...page.orderBy).limit(input.limit + 1)
  return page.finish(rows)
}
