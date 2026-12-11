import { helpIndexError, helpIndexStatus } from '../lib/help-search/management'
import { and, asc, eq, ilike, sql, inArray, ne } from 'drizzle-orm'
import { helpArticle, helpArticleLocale, helpCollection, organization } from '../db/schemas'
import type { ContentReader } from './content-context'
import { createError } from 'h3'
import { normalizeLocale, type LocaleCode } from '../../shared/constants/locales'
import { resolveMultilingual, resolvePortalLocale } from '../../shared/utils/multilingual'

function localizeCollection(
  collection: {
    name: string
    description: string | null
    locales?: Record<string, { name?: string; description?: string | null }> | null
  },
  requestedLocale: LocaleCode | null,
  defaultLocale: LocaleCode,
) {
  const entry = requestedLocale ? collection.locales?.[requestedLocale] : undefined
  const fallback = collection.locales?.[defaultLocale]
  return {
    name: entry?.name?.trim() || fallback?.name?.trim() || collection.name,
    description: entry?.description !== undefined
      ? (entry.description ?? collection.description)
      : (fallback?.description !== undefined ? fallback.description : collection.description),
  }
}

function buildArticleLocaleMap(
  rows: Array<{
    articleId: string
    locale: string
    publishedTitle: string | null
    publishedDescription: string | null
    publishedContent: string | null
    status: string
  }>,
) {
  const map = new Map<string, Map<string, typeof rows[number]>>()
  for (const row of rows) {
    let byLoc = map.get(row.articleId)
    if (!byLoc) {
      byLoc = new Map()
      map.set(row.articleId, byLoc)
    }
    byLoc.set(row.locale, row)
  }
  return map
}

function resolvePublishedArticleFields(
  base: {
    id: string
    title: string
    description: string | null
    content?: string
  },
  byLocale: Map<string, {
    locale: string
    publishedTitle: string | null
    publishedDescription: string | null
    publishedContent: string | null
    status: string
  }> | undefined,
  requestedLocale: LocaleCode | null,
  defaultLocale: LocaleCode,
) {
  const candidates = [...new Set([
    requestedLocale,
    defaultLocale,
    ...(byLocale ? [...byLocale.keys()].map(k => normalizeLocale(k)) : []),
  ].filter((v): v is LocaleCode => Boolean(v)))]
  for (const code of candidates) {
    const match = byLocale?.get(code)
    if (match && match.status === 'published' && match.publishedTitle && (base.content === undefined || match.publishedContent)) {
      return {
        title: match.publishedTitle,
        description: match.publishedDescription,
        content: match.publishedContent ?? base.content ?? '',
        resolvedLocale: code,
        fallbackFromLocale: requestedLocale && code !== requestedLocale ? code : null,
      }
    }
  }
  return {
    title: base.title,
    description: base.description,
    content: base.content ?? '',
    resolvedLocale: defaultLocale,
    fallbackFromLocale: requestedLocale && defaultLocale !== requestedLocale ? defaultLocale : null,
  }
}

export async function listManagementArticles(context: ContentReader, input: { q?: string; collectionId?: string; status?: 'published' | 'unpublished' | 'draft' | 'archived'; page: number; pageSize: number }) {
  const { db, orgId } = context
  const { q, page, pageSize } = input
  const where = and(eq(helpArticle.orgId, orgId), q ? ilike(helpArticle.title, `%${q}%`) : undefined,
    input.collectionId ? eq(helpArticle.collectionId, input.collectionId) : undefined,
    input.status === 'unpublished' ? inArray(helpArticle.status, ['draft', 'archived']) : input.status ? eq(helpArticle.status, input.status) : undefined)

  const [countResult] = await db
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(helpArticle)
    .innerJoin(helpCollection, and(eq(helpArticle.collectionId, helpCollection.id), eq(helpCollection.orgId, orgId)))
    .where(where)

  const rows = await db
    .select({
      id: helpArticle.id,
      shortId: helpArticle.shortId,
      slug: helpArticle.slug,
      title: helpArticle.title,
      status: helpArticle.status,
      aiEnabled: helpArticle.aiEnabled,
      indexError: helpIndexError(),
      indexStatus: helpIndexStatus(),
      position: helpArticle.position,
      updatedAt: helpArticle.updatedAt,
      publishedAt: helpArticle.publishedAt,
      collectionId: helpCollection.id,
      collectionName: helpCollection.name,
      collectionVisible: helpCollection.visible,
      collectionAiEnabled: helpCollection.aiEnabled,
    })
    .from(helpArticle)
    .innerJoin(helpCollection, and(eq(helpArticle.collectionId, helpCollection.id), eq(helpCollection.orgId, orgId)))
    .where(where)
    .orderBy(asc(helpCollection.position), asc(helpArticle.position), asc(helpArticle.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize)

  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const supported = resolveMultilingual(org?.metadata).supportedLocales
  const articleIds = rows.map(r => r.id)
  const localeRows = articleIds.length
    ? await db.select({
        articleId: helpArticleLocale.articleId,
        locale: helpArticleLocale.locale,
        title: helpArticleLocale.title,
        content: helpArticleLocale.content,
        status: helpArticleLocale.status,
      }).from(helpArticleLocale).where(inArray(helpArticleLocale.articleId, articleIds))
    : []

  const summaryByArticle = new Map<string, { publishedCount: number; readyToCheckCount: number; outOfSyncCount: number; totalSupported: number }>()
  for (const r of rows) {
    const own = localeRows.filter(l => l.articleId === r.id && supported.includes(l.locale as LocaleCode))
    const filledCount = own.filter(l => l.title.trim().length > 0 && l.content.trim().length > 0).length
    summaryByArticle.set(r.id, {
      publishedCount: r.status === 'published' ? own.filter(l => l.status === 'published').length : filledCount,
      readyToCheckCount: 0,
      outOfSyncCount: 0,
      totalSupported: supported.length,
    })
  }

  return {
    data: rows.map(({ collectionId, collectionName, collectionVisible, collectionAiEnabled, ...a }) => ({
      ...a,
      localeSummary: summaryByArticle.get(a.id),
      collection: { id: collectionId, name: collectionName, visible: collectionVisible, aiEnabled: collectionAiEnabled },
    })),
    pagination: { page, pageSize, total: countResult?.total ?? 0 },
  }
}

export async function listManagementCollections(context: ContentReader, flat: boolean) {
  const { db, orgId } = context
  const fields = {
    id: helpCollection.id,
    name: helpCollection.name,
    description: helpCollection.description,
    locales: helpCollection.locales,
    icon: helpCollection.icon,
    visible: helpCollection.visible,
    aiEnabled: helpCollection.aiEnabled,
    position: helpCollection.position,
  }

  const collections = await db
    .select(fields)
    .from(helpCollection)
    .where(eq(helpCollection.orgId, orgId))
    .orderBy(asc(helpCollection.position), asc(helpCollection.id))

  if (flat) {
    const counts = await db.select({
      collectionId: helpArticle.collectionId,
      articleCount: sql<number>`count(*)::int`,
      aiUsableCount: sql<number>`count(*) FILTER(WHERE ${helpArticle.aiEnabled})::int`,
    }).from(helpArticle).where(eq(helpArticle.orgId, orgId)).groupBy(helpArticle.collectionId)
    return {
      data: collections.map(c => ({
        ...c,
        articleCount: counts.find(n => n.collectionId === c.id)?.articleCount ?? 0,
        aiUsableCount: c.aiEnabled ? counts.find(n => n.collectionId === c.id)?.aiUsableCount ?? 0 : 0,
      })),
    }
  }

  const articles = collections.length
    ? await db
        .select({
          id: helpArticle.id,
          collectionId: helpArticle.collectionId,
          title: helpArticle.title,
          status: helpArticle.status,
          aiEnabled: helpArticle.aiEnabled,
          indexError: helpIndexError(),
          indexStatus: helpIndexStatus(),
          position: helpArticle.position,
          updatedAt: helpArticle.updatedAt,
        })
        .from(helpArticle)
        .where(and(eq(helpArticle.orgId, orgId), inArray(helpArticle.collectionId, collections.map(c => c.id))))
        .orderBy(asc(helpArticle.position), asc(helpArticle.id))
    : []

  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const supported = resolveMultilingual(org?.metadata).supportedLocales
  const articleIds = articles.map(a => a.id)
  const localeRows = articleIds.length
    ? await db.select({
        articleId: helpArticleLocale.articleId,
        locale: helpArticleLocale.locale,
        title: helpArticleLocale.title,
        content: helpArticleLocale.content,
        status: helpArticleLocale.status,
      }).from(helpArticleLocale).where(inArray(helpArticleLocale.articleId, articleIds))
    : []

  return {
    data: collections.map((c) => {
      const own = articles.filter(a => a.collectionId === c.id)
      return {
        ...c,
        articleCount: own.length,
        articles: own.map(({ collectionId: _collectionId, ...a }) => {
          const ownLocs = localeRows.filter(l => l.articleId === a.id && supported.includes(l.locale as LocaleCode))
          const filledCount = ownLocs.filter(l => l.title.trim().length > 0 && l.content.trim().length > 0).length
          return {
            ...a,
            localeSummary: {
              publishedCount: a.status === 'published' ? ownLocs.filter(l => l.status === 'published').length : filledCount,
              readyToCheckCount: 0,
              outOfSyncCount: 0,
              totalSupported: supported.length,
            },
          }
        }),
      }
    }),
  }
}

export async function getHelpStats(context: ContentReader) {
  const { db, orgId } = context
  const [collections] = await db
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(helpCollection)
    .where(eq(helpCollection.orgId, orgId))

  const [articles] = await db
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(helpArticle)
    .where(eq(helpArticle.orgId, orgId))

  return { collectionCount: collections?.total ?? 0, articleCount: articles?.total ?? 0 }
}

export async function listPublicCollections(context: ContentReader, localeInput?: string) {
  const { db, orgId } = context
  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const multilingual = resolveMultilingual(org?.metadata)
  const requestedLocale = resolvePortalLocale(multilingual, localeInput)

  const rows = await db
    .select({
      id: helpCollection.id,
      name: helpCollection.name,
      description: helpCollection.description,
      locales: helpCollection.locales,
      icon: helpCollection.icon,
      articleCount: sql<number>`cast(count(${helpArticle.id}) as int)`,
    })
    .from(helpCollection)
    .innerJoin(helpArticle, and(
      eq(helpArticle.collectionId, helpCollection.id),
      eq(helpArticle.status, 'published'),
    ))
    .where(and(eq(helpCollection.orgId, orgId), eq(helpCollection.visible, true)))
    .groupBy(helpCollection.id, helpCollection.position)
    .orderBy(asc(helpCollection.position), asc(helpCollection.id))

  return {
    data: rows.map((row) => {
      const localized = localizeCollection(row, requestedLocale, multilingual.defaultLocale)
      return {
        id: row.id,
        name: localized.name,
        description: localized.description,
        icon: row.icon,
        articleCount: row.articleCount,
      }
    }),
  }
}

export async function getPublicCollection(context: ContentReader, id: string, localeInput?: string) {
  const { db, orgId } = context
  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const multilingual = resolveMultilingual(org?.metadata)
  const requestedLocale = resolvePortalLocale(multilingual, localeInput)

  const [collectionRow] = await db
    .select({
      id: helpCollection.id,
      name: helpCollection.name,
      description: helpCollection.description,
      locales: helpCollection.locales,
      icon: helpCollection.icon,
    })
    .from(helpCollection)
    .where(and(
      eq(helpCollection.id, id),
      eq(helpCollection.orgId, orgId),
      eq(helpCollection.visible, true),
    ))
    .limit(1)

  if (!collectionRow) {
    throw createError({ statusCode: 404, message: 'Not found' })
  }

  const localizedCollection = localizeCollection(collectionRow, requestedLocale, multilingual.defaultLocale)

  const articleRows = await db
    .select({
      id: helpArticle.id,
      shortId: helpArticle.shortId,
      slug: helpArticle.slug,
      title: helpArticle.title,
      description: helpArticle.description,
      updatedAt: helpArticle.updatedAt,
    })
    .from(helpArticle)
    .where(and(eq(helpArticle.orgId, orgId), eq(helpArticle.collectionId, id), eq(helpArticle.status, 'published')))
    .orderBy(asc(helpArticle.position), asc(helpArticle.id))

  const articleIds = articleRows.map(a => a.id)
  const localeRows = articleIds.length
    ? await db.select({
        articleId: helpArticleLocale.articleId,
        locale: helpArticleLocale.locale,
        publishedTitle: helpArticleLocale.publishedTitle,
        publishedDescription: helpArticleLocale.publishedDescription,
        publishedContent: helpArticleLocale.publishedContent,
        status: helpArticleLocale.status,
      }).from(helpArticleLocale).where(and(inArray(helpArticleLocale.articleId, articleIds), eq(helpArticleLocale.status, 'published')))
    : []
  const localeMap = buildArticleLocaleMap(localeRows)

  return {
    collection: {
      id: collectionRow.id,
      name: localizedCollection.name,
      description: localizedCollection.description,
      icon: collectionRow.icon,
    },
    articles: articleRows.map((a) => {
      const resolved = resolvePublishedArticleFields(a, localeMap.get(a.id), requestedLocale, multilingual.defaultLocale)
      return {
        shortId: a.shortId,
        slug: a.slug,
        title: resolved.title,
        description: resolved.description,
        updatedAt: a.updatedAt,
        resolvedLocale: resolved.resolvedLocale,
        fallbackFromLocale: resolved.fallbackFromLocale,
      }
    }),
  }
}

export async function getPublicArticle(context: ContentReader, shortId: string, localeInput?: string) {
  const { db, orgId } = context
  const { articleRecord } = await import('./help-center')
  const row = await articleRecord(context, shortId, 'public', false, 'shortId')

  const [org] = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1)
  const multilingual = resolveMultilingual(org?.metadata)
  const requestedLocale = resolvePortalLocale(multilingual, localeInput)

  const siblingsRaw = await db
    .select({
      id: helpArticle.id,
      shortId: helpArticle.shortId,
      slug: helpArticle.slug,
      title: helpArticle.title,
      description: helpArticle.description,
    })
    .from(helpArticle)
    .where(and(
      eq(helpArticle.orgId, orgId),
      eq(helpArticle.collectionId, row.collectionId),
      eq(helpArticle.status, 'published'),
      ne(helpArticle.id, row.id),
    ))
    .orderBy(asc(helpArticle.position), asc(helpArticle.id))

  const allIds = [row.id, ...siblingsRaw.map(s => s.id)]
  const localeRows = await db.select({
    articleId: helpArticleLocale.articleId,
    locale: helpArticleLocale.locale,
    publishedTitle: helpArticleLocale.publishedTitle,
    publishedDescription: helpArticleLocale.publishedDescription,
    publishedContent: helpArticleLocale.publishedContent,
    status: helpArticleLocale.status,
  }).from(helpArticleLocale).where(and(inArray(helpArticleLocale.articleId, allIds), eq(helpArticleLocale.status, 'published')))
  const localeMap = buildArticleLocaleMap(localeRows)

  const resolvedMain = resolvePublishedArticleFields(row, localeMap.get(row.id), requestedLocale, multilingual.defaultLocale)
  const localizedCollection = localizeCollection(
    { name: row.collection.name, description: null, locales: row.collection.locales },
    requestedLocale,
    multilingual.defaultLocale,
  )

  return {
    shortId: row.shortId,
    canonicalSlug: row.slug,
    title: resolvedMain.title,
    description: resolvedMain.description,
    content: resolvedMain.content,
    publishedLocales: multilingual.supportedLocales.filter(code => {
      const snapshot = localeMap.get(row.id)?.get(code)
      return snapshot?.publishedTitle && snapshot.publishedContent
    }),
    resolvedLocale: resolvedMain.resolvedLocale,
    fallbackFromLocale: resolvedMain.fallbackFromLocale,
    publishedAt: row.publishedAt,
    updatedAt: row.updatedAt,
    collection: { id: row.collectionId, name: localizedCollection.name },
    siblings: siblingsRaw.map((s) => {
      const resolved = resolvePublishedArticleFields(s, localeMap.get(s.id), requestedLocale, multilingual.defaultLocale)
      return {
        shortId: s.shortId,
        slug: s.slug,
        title: resolved.title,
        description: resolved.description,
      }
    }),
  }
}
