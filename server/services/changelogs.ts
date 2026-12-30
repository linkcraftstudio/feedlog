import { cursorPage, literalSubstring, type CursorPageInput } from './query-pagination'
import { and, eq, ilike, or, sql } from 'drizzle-orm'
import { getRequestURL } from 'h3'
import type { z } from 'zod'
import { changelog, changelogLocale, changelogReaction, organization } from '../db/schemas'
import {
  createChangelogSchema,
  updateChangelogSchema,
} from '../../shared/schemas/changelog'
import { DEFAULT_LOCALE, normalizeLocale, type LocaleCode } from '../../shared/constants/locales'
import { resolveMultilingual } from '../../shared/utils/multilingual'
import { notifySlackChangelogPublished } from '../lib/integrations/slack-notifications'
import { contentError, requireModerator, type ContentReader, type ContentContext } from './content-context'

async function resolveOrgMultilingualConfig(context: ContentReader) {
  const [org] = await context.db
    .select({ metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, context.orgId))
    .limit(1)
  return resolveMultilingual(org?.metadata)
}

export async function changelogRecord(context: ContentReader, id: string, lock = false) {
  const query = context.db.select({
    ...changelogSummaryFields,
    content: changelog.content,
    publishedContent: changelog.publishedContent,
  }).from(changelog).where(and(eq(changelog.id, id), eq(changelog.orgId, context.orgId)))
  const [record] = await (lock ? query.for('update') : query)
  if (!record) throw contentError(404, 'Changelog not found')
  return record
}

async function upsertChangelogLocaleDraft(
  db: Pick<ContentContext['db'], 'execute'>,
  input: {
    changelogId: string
    locale: LocaleCode
    title: string
    content: string
    publishNow: boolean
    publishedAt: Date | null
  },
) {
  const publishedAtIso = input.publishNow ? (input.publishedAt ?? new Date()).toISOString() : null
  await db.execute(sql`INSERT INTO changelog_locale(
      changelog_id,locale,title,content,published_title,published_content,
      status,published_at,updated_at
    ) VALUES(
      ${input.changelogId},${input.locale},${input.title},${input.content},
      ${input.publishNow ? input.title : null},${input.publishNow ? input.content : null},
      ${input.publishNow ? 'published' : 'draft'},
      ${publishedAtIso}::timestamptz,clock_timestamp()
    )
    ON CONFLICT(changelog_id,locale) DO UPDATE SET
      title=excluded.title,
      content=excluded.content,
      published_title=CASE WHEN ${input.publishNow} THEN excluded.title ELSE changelog_locale.published_title END,
      published_content=CASE WHEN ${input.publishNow} THEN excluded.content ELSE changelog_locale.published_content END,
      status=CASE WHEN ${input.publishNow} THEN 'published' ELSE changelog_locale.status END,
      published_at=CASE WHEN ${input.publishNow} THEN coalesce(changelog_locale.published_at, ${publishedAtIso}::timestamptz) ELSE changelog_locale.published_at END,
      updated_at=clock_timestamp()`)
}

function pickPrimaryChangelogEntry(
  entries: Map<LocaleCode, { title: string; content: string }>,
  preferred: Array<LocaleCode | null | undefined>,
): [LocaleCode, { title: string; content: string }] | null {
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

export async function createChangelog(context: ContentContext, body: z.infer<typeof createChangelogSchema>) {
  requireModerator(context)
  const input = createChangelogSchema.parse(body)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const initialLocale = multilingual.defaultLocale

  const localeEntries = new Map<LocaleCode, { title: string; content: string }>()
  if (input.locales) {
    for (const [rawCode, val] of Object.entries(input.locales)) {
      const code = normalizeLocale(rawCode)
      if (!code || !val) continue
      if (val.title.trim() && val.content.trim()) {
        localeEntries.set(code, { title: val.title.trim(), content: val.content })
      }
    }
  }
  if (input.locales === undefined && input.title.trim() && input.content.trim()) {
    localeEntries.set(initialLocale, { title: input.title.trim(), content: input.content })
  }

  if (!localeEntries.size) throw contentError(400, 'At least one filled language is required')
  const primary = pickPrimaryChangelogEntry(localeEntries, [multilingual.defaultLocale, initialLocale])
  const primaryTitle = primary?.[1].title ?? input.title
  const primaryContent = primary?.[1].content ?? input.content

  const [record] = await context.db.insert(changelog).values({
    title: primaryTitle,
    content: primaryContent,
    categories: input.categories,
    cover: input.cover ?? null,
    orgId: context.orgId,
    authorId: context.userId,
    slug: await generateChangelogSlug(primaryTitle),
  }).returning()

  for (const [loc, entry] of localeEntries.entries()) {
    await upsertChangelogLocaleDraft(context.db, {
      changelogId: record!.id,
      locale: loc,
      title: entry.title,
      content: entry.content,
      publishNow: false,
      publishedAt: null,
    })
  }
  return record!
}

export async function updateChangelog(context: ContentContext, id: string, body: z.infer<typeof updateChangelogSchema>) {
  requireModerator(context)
  const input = updateChangelogSchema.parse(body)
  if (!Object.values(input).some(value => value !== undefined)) throw contentError(400, 'No fields to update')
  const existing = await changelogRecord(context, id, true)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const fallbackLocale = multilingual.defaultLocale ?? DEFAULT_LOCALE

  const existingRows = await context.db
    .select()
    .from(changelogLocale)
    .where(eq(changelogLocale.changelogId, id))

  const mergedEntries = new Map<LocaleCode, { title: string; content: string }>()
  for (const row of existingRows) {
    const code = normalizeLocale(row.locale)
    if (!code) continue
    mergedEntries.set(code, { title: row.title, content: row.content })
  }
  if (!existingRows.length && input.locales === undefined && existing.title.trim() && existing.content.trim()) {
    mergedEntries.set(fallbackLocale, { title: existing.title, content: existing.content })
  }

  const clearedLocales = new Set<LocaleCode>()
  const touchedLocales = new Set<LocaleCode>()
  if (input.locales) {
    for (const [rawCode, val] of Object.entries(input.locales)) {
      const code = normalizeLocale(rawCode)
      if (!code || !val) continue
      touchedLocales.add(code)
      if (val.title.trim() && val.content.trim()) {
        mergedEntries.set(code, { title: val.title.trim(), content: val.content })
      } else {
        mergedEntries.delete(code)
        clearedLocales.add(code)
      }
    }
  } else if (input.title !== undefined || input.content !== undefined) {
    const prev = mergedEntries.get(fallbackLocale)
    mergedEntries.set(fallbackLocale, {
      title: input.title ?? prev?.title ?? existing.title,
      content: input.content ?? prev?.content ?? existing.content,
    })
    touchedLocales.add(fallbackLocale)
  }

  const primary = pickPrimaryChangelogEntry(mergedEntries, [fallbackLocale])
  const primaryTitle = primary?.[1].title ?? input.title ?? existing.title
  const primaryContent = primary?.[1].content ?? input.content ?? existing.content

  const [record] = await context.db.update(changelog).set({
    title: primaryTitle,
    content: primaryContent,
    ...(input.categories !== undefined ? { categories: input.categories } : {}),
    ...(input.cover !== undefined ? { cover: input.cover } : {}),
    ...(existing.status === 'published' ? { status: 'needs_update' } : {}),
  }).where(and(eq(changelog.id, id), eq(changelog.orgId, context.orgId))).returning()

  const isPublishedParent = existing.status === 'published' || existing.status === 'needs_update'
  for (const loc of clearedLocales) {
    if (isPublishedParent) {
      await context.db.update(changelogLocale).set({
        title: '',
        content: '',
        updatedAt: new Date(),
      }).where(and(eq(changelogLocale.changelogId, id), eq(changelogLocale.locale, loc)))
    } else {
      await context.db.delete(changelogLocale).where(and(eq(changelogLocale.changelogId, id), eq(changelogLocale.locale, loc)))
    }
  }

  const localesToSave = touchedLocales.size > 0
    ? [...touchedLocales].filter(loc => mergedEntries.has(loc))
    : [...mergedEntries.keys()]
  for (const loc of localesToSave) {
    const entry = mergedEntries.get(loc)
    if (!entry) continue
    await upsertChangelogLocaleDraft(context.db, {
      changelogId: id,
      locale: loc,
      title: entry.title,
      content: entry.content,
      publishNow: false,
      publishedAt: null,
    })
  }
  return record!
}

export async function publishChangelog(context: ContentContext, id: string) {
  requireModerator(context)
  const existing = await changelogRecord(context, id, true)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const rows = await context.db
    .select()
    .from(changelogLocale)
    .where(eq(changelogLocale.changelogId, id))

  const entries = new Map<LocaleCode, { title: string; content: string }>()
  for (const row of rows) {
    const code = normalizeLocale(row.locale)
    if (!code) continue
    if (row.title.trim() && row.content.trim()) {
      entries.set(code, { title: row.title, content: row.content })
    }
  }
  const fallbackLoc = multilingual.defaultLocale ?? DEFAULT_LOCALE
  if (!rows.length && existing.title.trim() && existing.content.trim()) {
    entries.set(fallbackLoc, { title: existing.title, content: existing.content })
  }

  const primary = pickPrimaryChangelogEntry(entries, [fallbackLoc])
  if (!primary) throw contentError(400, 'Title and content are required to publish')

  const publishedAt = new Date()
  const [record] = await context.db.update(changelog).set({
    title: primary[1].title,
    content: primary[1].content,
    publishedTitle: primary[1].title,
    publishedContent: primary[1].content,
    publishedCategories: existing.categories,
    publishedCover: existing.cover,
    status: 'published',
    publishedAt,
  }).where(and(eq(changelog.id, id), eq(changelog.orgId, context.orgId))).returning()

  // Remove cleared draft rows and publish all filled locales together
  for (const row of rows) {
    const code = normalizeLocale(row.locale)
    if (!code || !entries.has(code)) {
      await context.db.delete(changelogLocale).where(and(eq(changelogLocale.changelogId, id), eq(changelogLocale.locale, row.locale)))
    }
  }
  for (const [loc, entry] of entries.entries()) {
    await upsertChangelogLocaleDraft(context.db, {
      changelogId: id,
      locale: loc,
      title: entry.title,
      content: entry.content,
      publishNow: true,
      publishedAt,
    })
  }
  const isUpdate = existing.status !== 'draft'
  const requestOrigin = context.event ? getRequestURL(context.event).origin : undefined
  context.afterCommit.push(() =>
    notifySlackChangelogPublished({
      orgId: context.orgId,
      changelogId: id,
      isUpdate,
      requestOrigin,
    }).catch(err => console.error('[slack] changelog notify failed', err)),
  )
  return record!
}

export async function unpublishChangelog(context: ContentContext, id: string) {
  requireModerator(context)
  const existing = await changelogRecord(context, id, true)
  if (existing.status === 'draft') {
    throw contentError(409, 'Only a published changelog can be unpublished')
  }
  const [record] = await context.db.update(changelog).set({
    status: 'draft',
    publishedTitle: null,
    publishedContent: null,
    publishedCategories: null,
    publishedCover: null,
    publishedAt: null,
  }).where(and(eq(changelog.id, id), eq(changelog.orgId, context.orgId))).returning()

  await context.db.update(changelogLocale).set({
    status: 'draft',
    publishedTitle: null,
    publishedContent: null,
    publishedAt: null,
    updatedAt: new Date(),
  }).where(eq(changelogLocale.changelogId, id))

  return record!
}

export async function deleteChangelog(context: ContentContext, id: string) {
  requireModerator(context)
  await changelogRecord(context, id, true)
  await context.db.delete(changelogReaction).where(eq(changelogReaction.changelogId, id))
  await context.db.delete(changelog).where(and(eq(changelog.id, id), eq(changelog.orgId, context.orgId)))
  return { id, deleted: true }
}

export async function getChangelogLocales(context: ContentReader, changelogId: string) {
  const base = await changelogRecord(context, changelogId)
  const multilingual = await resolveOrgMultilingualConfig(context)
  const rows = await context.db
    .select()
    .from(changelogLocale)
    .where(eq(changelogLocale.changelogId, changelogId))

  const byLocale = new Map(rows.map(r => [r.locale, r]))
  const locales = [...new Set<string>([...multilingual.supportedLocales, ...rows.map(r => r.locale)])]
  return {
    changelogId: base.id,
    supportedLocales: multilingual.supportedLocales,
    locales: locales.map((code) => {
      const row = byLocale.get(code)
      return {
        locale: code,
        title: row?.title ?? (code === multilingual.defaultLocale && !rows.length ? base.title : ''),
        content: row?.content ?? (code === multilingual.defaultLocale && !rows.length ? base.content : ''),
        publishedTitle: row?.publishedTitle ?? null,
        publishedContent: row?.publishedContent ?? null,
        status: row?.status ?? 'draft',
        publishedAt: row?.publishedAt?.toISOString() ?? null,
        updatedAt: row?.updatedAt?.toISOString() ?? base.updatedAt.toISOString(),
      }
    }),
  }
}

export const changelogSummaryFields = {
  id: changelog.id,
  orgId: changelog.orgId,
  authorId: changelog.authorId,
  slug: changelog.slug,
  status: changelog.status,
  title: changelog.title,
  categories: changelog.categories,
  cover: changelog.cover,
  publishedTitle: changelog.publishedTitle,
  publishedCategories: changelog.publishedCategories,
  publishedCover: changelog.publishedCover,
  publishedAt: changelog.publishedAt,
  createdAt: changelog.createdAt,
  updatedAt: changelog.updatedAt,
}

export function changelogConditions(orgId: string, status?: string) {
  return [eq(changelog.orgId, orgId), status ? eq(changelog.status, status) : undefined]
}

export async function listChangelogs(context: ContentReader, input: CursorPageInput & { query?: string; status?: string; sort?: 'created_desc' | 'created_asc' | 'updated_desc' }) {
  const filter = { query: input.query, status: input.status, sort: input.sort }
  const page = await cursorPage(input, { kind: 'changelogs', organizationId: context.orgId, filter, sort: input.sort === 'updated_desc' ? 'updated_at' : 'created_at', ascending: input.sort === 'created_asc' }, input.sort === 'updated_desc' ? changelog.updatedAt : changelog.createdAt, changelog.id, input.sort === 'created_asc')
  const rows = await context.db.select({ ...changelogSummaryFields, cursorKey: page.cursorKey }).from(changelog)
    .where(and(...changelogConditions(context.orgId, input.status), input.query ? or(ilike(changelog.title, literalSubstring(input.query)), ilike(changelog.content, literalSubstring(input.query))) : undefined, page.after))
    .orderBy(...page.orderBy).limit(input.limit + 1)
  return page.finish(rows)
}
