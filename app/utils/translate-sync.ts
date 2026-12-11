import type { LocaleCode } from '#layers/feedlog/shared/constants/locales'

export type SyncLocaleStatus = 'pending' | 'running' | 'done' | 'failed'

export interface TranslateSyncProgress {
  done: number
  total: number
  statuses: Partial<Record<LocaleCode, SyncLocaleStatus>>
}

function isTranslationUnconfiguredError(err: unknown): boolean {
  const e = err as {
    statusCode?: number
    status?: number
    response?: { status?: number }
    data?: { code?: string; data?: { code?: string } }
  }
  const status = e?.statusCode ?? e?.status ?? e?.response?.status
  const code = e?.data?.data?.code ?? e?.data?.code
  return status === 503 || code === 'translation_unconfigured'
}

export async function runConcurrentTranslateSync(options: {
  sourceLocale: LocaleCode
  targetLocales: LocaleCode[]
  fields: Record<string, string>
  format?: 'text' | 'markdown'
  maxLengths?: Record<string, number>
  concurrency?: number
  onProgress?: (progress: TranslateSyncProgress) => void
  onLocaleSuccess?: (locale: LocaleCode, fields: Record<string, string>) => void
}): Promise<{ applied: LocaleCode[]; failed: LocaleCode[] }> {
  const queue = [...options.targetLocales]
  const total = queue.length
  if (!total) return { applied: [], failed: [] }

  const statuses: Partial<Record<LocaleCode, SyncLocaleStatus>> = {}
  for (const code of queue) {
    statuses[code] = 'pending'
  }

  let done = 0
  const applied: LocaleCode[] = []
  const failed: LocaleCode[] = []
  let fatalError: unknown = null

  const emitProgress = () => {
    options.onProgress?.({
      done,
      total,
      statuses: { ...statuses },
    })
  }

  emitProgress()

  let cursor = 0
  const workerCount = Math.max(1, Math.min(options.concurrency ?? 3, total))

  async function worker() {
    while (cursor < queue.length && !fatalError) {
      const targetLocale = queue[cursor++]!
      statuses[targetLocale] = 'running'
      emitProgress()

      try {
        const res = await $fetch<{
          detectedSourceLocale: string | null
          fields: Record<string, string>
        }>('/api/translations', {
          method: 'POST',
          body: {
            fields: options.fields,
            targetLocale,
            sourceLocale: options.sourceLocale,
            format: options.format ?? 'markdown',
            ...(options.maxLengths ? { maxLengths: options.maxLengths } : {}),
          },
        })

        if (res.fields && Object.values(res.fields).some(v => typeof v === 'string' && v.trim())) {
          statuses[targetLocale] = 'done'
          applied.push(targetLocale)
          options.onLocaleSuccess?.(targetLocale, res.fields)
        } else {
          statuses[targetLocale] = 'failed'
          failed.push(targetLocale)
        }
      } catch (err) {
        if (isTranslationUnconfiguredError(err)) {
          fatalError = err
          statuses[targetLocale] = 'failed'
          emitProgress()
          return
        }
        statuses[targetLocale] = 'failed'
        failed.push(targetLocale)
      }

      done++
      emitProgress()
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  if (fatalError) {
    throw fatalError
  }

  return { applied, failed }
}
