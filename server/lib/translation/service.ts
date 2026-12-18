import { createHash } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { normalizeLanguageCode } from '../../../shared/constants/locales'
import {
  contentTranslation,
  type ContentTranslationEntityType,
  type ContentTranslationPayload,
} from '../../db/schemas/translation'
import type { ContentDatabase } from '../../services/content-context'
import { LONG_MARKDOWN_CHUNK_CHARS, runWithConcurrency, splitMarkdownChunks } from './chunk'
import { isTranslationConfigured, translateFields } from './client'
import { resolveStaticSampleTranslation } from './sample-static'
import { Singleflight } from './singleflight'

export type TranslationCacheDb = Pick<ContentDatabase, 'select' | 'insert' | 'update' | 'execute'>

const translationFlight = new Singleflight()

const BOT_UA_PATTERN = /bot|crawler|spider|slurp|mediapartners|facebookexternalhit|twitterbot|slackbot|discordbot|whatsapp|telegrambot|applebot|bingpreview|headlesschrome|playwright|puppeteer|curl\/|wget\//i

export function isBotUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false
  return BOT_UA_PATTERN.test(ua)
}

export function computeTranslationHash(fields: Record<string, string | null | undefined>): string {
  return createHash('sha256')
    .update(JSON.stringify(fields))
    .digest('hex')
}

export interface CachedTranslationEntry {
  status: 'pending' | 'ready' | 'failed'
  sourceLocale: string | null
  payload: ContentTranslationPayload
  updatedAt?: string
}

export interface CacheableTranslationItem<TPayload extends ContentTranslationPayload = ContentTranslationPayload> {
  id: string
  sourceHash: string
  fields: Record<string, string>
  buildPayload?: (translatedFields: Record<string, string>) => TPayload
}

export interface TranslateTextOptions {
  fields: Record<string, string>
  targetLocale: string
  sourceLocale?: string
  format?: 'text' | 'markdown'
  maxLengths?: Readonly<Record<string, number>>
  glossary?: readonly string[]
  context?: string
  timeoutMs?: number
  chunkChars?: number
  translator?: typeof translateFields
}

export function portalWelcomeEntityId(orgId: string): string {
  const hex = createHash('sha256').update(`portal_welcome:${orgId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export async function readCachedTranslations(
  db: TranslationCacheDb,
  entityType: ContentTranslationEntityType,
  entityIds: string[],
  targetLocale: string,
  expectedHashes?: Map<string, string>,
): Promise<Map<string, CachedTranslationEntry>> {
  const result = new Map<string, CachedTranslationEntry>()
  if (!entityIds.length) return result

  const rows = await db
    .select({
      entityId: contentTranslation.entityId,
      sourceLocale: contentTranslation.sourceLocale,
      sourceHash: contentTranslation.sourceHash,
      payload: contentTranslation.payload,
      updatedAt: contentTranslation.updatedAt,
    })
    .from(contentTranslation)
    .where(and(
      eq(contentTranslation.entityType, entityType),
      eq(contentTranslation.locale, targetLocale),
      inArray(contentTranslation.entityId, entityIds),
      eq(contentTranslation.status, 'ready'),
    ))

  for (const row of rows) {
    const expected = expectedHashes?.get(row.entityId)
    if (!expectedHashes || (expected && row.sourceHash === expected)) {
      result.set(row.entityId, {
        status: 'ready',
        sourceLocale: row.sourceLocale,
        payload: row.payload,
        updatedAt: row.updatedAt.toISOString(),
      })
    }
  }
  return result
}

export async function translateWithCache<TPayload extends ContentTranslationPayload = ContentTranslationPayload>(options: {
  db: TranslationCacheDb
  orgId: string
  entityType: ContentTranslationEntityType
  items: Array<CacheableTranslationItem<TPayload>>
  targetLocale: string
  glossary?: readonly string[]
  context?: string
  timeoutMs?: number
  translator?: typeof translateFields
}): Promise<Map<string, CachedTranslationEntry>> {
  const uniqueItems: Array<CacheableTranslationItem<TPayload>> = []
  const seen = new Set<string>()
  for (const item of options.items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    uniqueItems.push(item)
  }
  if (!uniqueItems.length) return new Map()

  const expectedHashes = new Map(uniqueItems.map(i => [i.id, i.sourceHash]))
  const out = await readCachedTranslations(
    options.db,
    options.entityType,
    uniqueItems.map(i => i.id),
    options.targetLocale,
    expectedHashes,
  )

  const missing = uniqueItems.filter(i => !out.has(i.id))
  if (!missing.length) return out

  const glossary = options.glossary ?? []
  const runTranslate = options.translator ?? translateFields
  const configured = Boolean(options.translator) || isTranslationConfigured()
  const timeoutMs = options.timeoutMs ?? 15_000

  await Promise.all(missing.map(async (item) => {
    const flightKey = `${options.entityType}:${item.id}:${options.targetLocale}:${item.sourceHash}`
    const entry = await translationFlight.run(flightKey, async () => {
      const recheck = await readCachedTranslations(options.db, options.entityType, [item.id], options.targetLocale, expectedHashes)
      const hit = recheck.get(item.id)
      if (hit) return hit

      const leaseResult = await options.db.execute(sql`INSERT INTO content_translation(
          entity_type,entity_id,locale,org_id,source_hash,status,payload,updated_at
        ) VALUES(${options.entityType},${item.id},${options.targetLocale},${options.orgId},${item.sourceHash},'pending','{}'::jsonb,clock_timestamp())
        ON CONFLICT(entity_type,entity_id,locale) DO UPDATE SET
          status='pending',
          source_hash=excluded.source_hash,
          updated_at=clock_timestamp()
        WHERE content_translation.source_hash <> excluded.source_hash
          OR content_translation.status = 'failed'
          OR (content_translation.status = 'pending' AND content_translation.updated_at < clock_timestamp() - interval '30 seconds')
        RETURNING entity_id`)

      const leaseRows = Array.isArray(leaseResult)
        ? leaseResult
        : ((leaseResult as { rows?: unknown[] }).rows ?? [])

      if (!leaseRows.length) {
        const [latest] = await options.db
          .select({
            status: contentTranslation.status,
            sourceLocale: contentTranslation.sourceLocale,
            sourceHash: contentTranslation.sourceHash,
            payload: contentTranslation.payload,
            updatedAt: contentTranslation.updatedAt,
          })
          .from(contentTranslation)
          .where(and(
            eq(contentTranslation.entityType, options.entityType),
            eq(contentTranslation.entityId, item.id),
            eq(contentTranslation.locale, options.targetLocale),
          ))
          .limit(1)
        if (latest && latest.status === 'ready' && latest.sourceHash === item.sourceHash) {
          return {
            status: 'ready' as const,
            sourceLocale: latest.sourceLocale,
            payload: latest.payload,
            updatedAt: latest.updatedAt.toISOString(),
          }
        }
        return { status: 'pending' as const, sourceLocale: null, payload: {} }
      }

      const currentVersion = and(
        eq(contentTranslation.entityType, options.entityType),
        eq(contentTranslation.entityId, item.id),
        eq(contentTranslation.locale, options.targetLocale),
        eq(contentTranslation.sourceHash, item.sourceHash),
        eq(contentTranslation.status, 'pending'),
      )

      const staticHit = resolveStaticSampleTranslation(options.entityType, item.fields, options.targetLocale)
      if (staticHit) {
        const payload = item.buildPayload ? item.buildPayload(staticHit.fields) : (staticHit.fields as ContentTranslationPayload)
        const now = new Date()
        await options.db.update(contentTranslation).set({
          status: 'ready',
          sourceLocale: staticHit.sourceLocale,
          payload,
          updatedAt: now,
        }).where(currentVersion)

        return {
          status: 'ready' as const,
          sourceLocale: staticHit.sourceLocale,
          payload,
          updatedAt: now.toISOString(),
        }
      }

      if (!configured) {
        await options.db.update(contentTranslation).set({ status: 'failed', updatedAt: new Date() })
          .where(currentVersion)
        return { status: 'failed' as const, sourceLocale: null, payload: {} }
      }

      try {
        const res = await runTranslate({
          targetLocale: options.targetLocale,
          glossary,
          context: options.context,
          fields: item.fields,
          timeoutMs,
        })
        const payload = item.buildPayload ? item.buildPayload(res.fields) : (res.fields as ContentTranslationPayload)
        const sourceLocale = res.detectedSourceLocale ?? null
        const now = new Date()
        await options.db.update(contentTranslation).set({
          status: 'ready',
          sourceLocale,
          payload,
          updatedAt: now,
        }).where(currentVersion)

        return {
          status: 'ready' as const,
          sourceLocale,
          payload,
          updatedAt: now.toISOString(),
        }
      } catch {
        await options.db.update(contentTranslation).set({
          status: 'failed',
          updatedAt: new Date(),
        }).where(currentVersion)
        return { status: 'failed' as const, sourceLocale: null, payload: {} }
      }
    })
    out.set(item.id, entry)
  }))

  return out
}

export async function translateText(options: TranslateTextOptions): Promise<{
  detectedSourceLocale: string | null
  fields: Record<string, string>
}> {
  const targetLocale = normalizeLanguageCode(options.targetLocale)
  if (!targetLocale) {
    throw new Error('Invalid targetLocale')
  }
  const sourceLocale = normalizeLanguageCode(options.sourceLocale) ?? undefined
  const format = options.format ?? 'text'

  const cleanFields: Record<string, string> = {}
  for (const [key, val] of Object.entries(options.fields)) {
    if (!val.trim()) continue
    cleanFields[key] = format === 'markdown' ? val : val.trim()
  }

  if (!Object.keys(cleanFields).length || (sourceLocale && sourceLocale === targetLocale)) {
    return {
      detectedSourceLocale: sourceLocale ?? null,
      fields: { ...options.fields },
    }
  }

  const runTranslate = options.translator ?? translateFields
  const chunkLimit = options.chunkChars ?? LONG_MARKDOWN_CHUNK_CHARS
  const timeoutMs = options.timeoutMs ?? (format === 'markdown' ? 55_000 : 15_000)

  const chunkedMap = new Map<string, string[]>()
  const firstCallFields: Record<string, string> = {}

  for (const [key, val] of Object.entries(cleanFields)) {
    if (format === 'markdown' && val.length > chunkLimit) {
      const chunks = splitMarkdownChunks(val, chunkLimit)
      if (chunks.length > 1) {
        chunkedMap.set(key, chunks)
        firstCallFields[key] = chunks[0]!
        continue
      }
    }
    firstCallFields[key] = val
  }

  const firstRes = await runTranslate({
    targetLocale,
    sourceLocale,
    glossary: options.glossary,
    context: options.context,
    fields: firstCallFields,
    timeoutMs,
  })
  const detectedSourceLocale = firstRes.detectedSourceLocale ?? sourceLocale ?? null
  const effectiveSource = sourceLocale ?? detectedSourceLocale ?? undefined

  const mergedFields: Record<string, string> = { ...firstRes.fields }

  for (const [key, chunks] of chunkedMap) {
    const restTranslated = await runWithConcurrency(chunks.slice(1), 3, async (chunk) => {
      const chunkRes = await runTranslate({
        targetLocale,
        sourceLocale: effectiveSource,
        glossary: options.glossary,
        context: options.context,
        fields: { [key]: chunk },
        timeoutMs,
      })
      return chunkRes.fields[key] ?? chunk
    })
    mergedFields[key] = [firstRes.fields[key] ?? chunks[0]!, ...restTranslated].join('\n')
  }

  const output: Record<string, string> = { ...options.fields }
  for (const [key, orig] of Object.entries(cleanFields)) {
    const translated = mergedFields[key] ?? orig
    const normalized = chunkedMap.has(key) || format === 'markdown' ? translated : (translated.trim() || orig)
    const limit = options.maxLengths?.[key]
    output[key] = limit ? normalized.slice(0, limit) : normalized
  }

  return {
    detectedSourceLocale,
    fields: output,
  }
}
