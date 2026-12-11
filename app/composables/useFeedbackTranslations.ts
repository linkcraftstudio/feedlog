import { formatLocaleDisplayName, normalizeLocale } from '#layers/feedlog/shared/constants/locales'
import {
  canOfferFeedbackTranslation,
  hasDistinctFeedbackTranslation,
  resolveFeedbackBadgeState,
  shouldDisplayFeedbackTranslation,
  type FeedbackOriginalFields,
} from '#layers/feedlog/shared/utils/feedback-translation-badge'

interface BatchTranslationItem {
  status: 'pending' | 'ready' | 'failed'
  sourceLocale?: string | null
  payload?: {
    title?: string
    excerpt?: string | null
    content?: string
  }
}

interface HydratedItemPayload {
  id: string
  translation?: {
    locale: string
    sourceLocale: string | null
    title?: string
    excerpt?: string | null
    content?: string
  } | null
}

interface HydratedBoardPayload {
  id: string
  locales?: Record<string, { name?: string }> | null
  translation?: {
    locale: string
    sourceLocale: string | null
    name?: string
    description?: string | null
  } | null
}

export function useFeedbackTranslations() {
  const { locale, t } = useI18n()
  const portalOrg = usePortalOrg()
  const route = useRoute()

  // Key: `${entityType}:${id}:${targetLocale}`
  const translations = useState<Record<string, BatchTranslationItem>>('feedback-translations', () => ({}))
  const showOriginalMap = useState<Record<string, boolean>>('feedback-translation-originals', () => ({}))
  const requestedPortalMap = useState<Record<string, boolean>>('feedback-translation-requested', () => ({}))
  const inFlightMap = useState<Record<string, boolean>>('feedback-translation-inflight', () => ({}))

  const isDashboard = computed(() => /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?dashboard(?:\/|$)/.test(route.path))
  const activeLocale = computed(() => normalizeLocale(locale.value) ?? portalOrg.value.multilingual.defaultLocale)
  const localeEnabled = computed(() => true)
  const targetLanguageLabel = computed(() => t('multilingual.editor.translate'))

  function seedFromSsr(
    entityType: 'post' | 'comment',
    items: HydratedItemPayload[],
  ) {
    for (const item of items) {
      if (!item.translation) continue
      const key = `${entityType}:${item.id}:${item.translation.locale}`
      translations.value[key] = {
        status: 'ready',
        sourceLocale: item.translation.sourceLocale,
        payload: {
          ...translations.value[key]?.payload,
          ...(item.translation.title !== undefined ? { title: item.translation.title } : {}),
          ...(item.translation.excerpt !== undefined ? { excerpt: item.translation.excerpt } : {}),
          ...(item.translation.content !== undefined ? { content: item.translation.content } : {}),
        },
      }
    }
  }

  function applyHydratedList(
    entityType: 'post' | 'comment',
    targetLocale: string,
    requestedIds: string[],
    items: HydratedItemPayload[],
  ) {
    const byId = new Map(items.map(item => [item.id, item]))
    for (const id of requestedIds) {
      const key = `${entityType}:${id}:${targetLocale}`
      const hit = byId.get(id)?.translation
      if (hit && hit.locale === targetLocale) {
        translations.value[key] = {
          status: 'ready',
          sourceLocale: hit.sourceLocale,
          payload: {
            ...translations.value[key]?.payload,
            ...(hit.title !== undefined ? { title: hit.title } : {}),
            ...(hit.excerpt !== undefined ? { excerpt: hit.excerpt } : {}),
            ...(hit.content !== undefined ? { content: hit.content } : {}),
          },
        }
      } else {
        translations.value[key] = { status: 'failed', sourceLocale: null }
      }
    }
  }

  async function requestBatch(entityType: 'post', entityIds: string[], force = false) {
    if (!import.meta.client || !localeEnabled.value || !entityIds.length) return
    const target = activeLocale.value
    const pendingIds = [...new Set(entityIds)].filter((id) => {
      const key = `${entityType}:${id}:${target}`
      if (inFlightMap.value[key]) return false
      const existing = translations.value[key]
      if (!existing) return true
      return force && existing.status === 'failed'
    })
    if (!pendingIds.length) return

    const endpoint = isDashboard.value ? '/api/admin/posts' : '/api/posts'
    for (let i = 0; i < pendingIds.length; i += 20) {
      const chunk = pendingIds.slice(i, i + 20)
      for (const id of chunk) inFlightMap.value[`${entityType}:${id}:${target}`] = true
      try {
        const res = await useApiFetch<{ data: HydratedItemPayload[] }>(endpoint, {
          query: {
            locale: target,
            translate: '1',
            ids: chunk.join(','),
          },
        })
        applyHydratedList(entityType, target, chunk, res.data ?? [])
      } catch {
        // Silent fail-open to original text
      } finally {
        for (const id of chunk) inFlightMap.value[`${entityType}:${id}:${target}`] = false
      }
    }
  }

  async function requestPostDetail(post: HydratedItemPayload & { slug: string }) {
    if (!import.meta.client || !localeEnabled.value) return
    const target = activeLocale.value
    const key = `post:${post.id}:${target}`
    const detailKey = `detail:${key}`
    if (translations.value[key]?.payload?.content !== undefined || inFlightMap.value[detailKey]) return
    inFlightMap.value[detailKey] = true
    try {
      const result = await useApiFetch<HydratedItemPayload>(`/api/posts/${encodeURIComponent(post.slug)}`, {
        query: { locale: target, translate: '1' },
      })
      seedFromSsr('post', [result])
    } catch {
      // Keep displaying the original body on translation failure.
    } finally {
      inFlightMap.value[detailKey] = false
    }
  }

  async function requestComments(postId: string, commentIds: string[], force = false) {
    if (!import.meta.client || !localeEnabled.value || !postId || !commentIds.length) return
    const target = activeLocale.value
    const pendingIds = [...new Set(commentIds)].filter((id) => {
      const key = `comment:${id}:${target}`
      if (inFlightMap.value[key]) return false
      const existing = translations.value[key]
      if (!existing) return true
      return force && existing.status === 'failed'
    })
    if (!pendingIds.length) return

    for (let i = 0; i < pendingIds.length; i += 20) {
      const chunk = pendingIds.slice(i, i + 20)
      for (const id of chunk) inFlightMap.value[`comment:${id}:${target}`] = true
      try {
        const res = await useApiFetch<{ data: HydratedItemPayload[] }>(`/api/posts/${postId}/comments`, {
          query: {
            locale: target,
            translate: '1',
            ids: chunk.join(','),
          },
        })
        applyHydratedList('comment', target, chunk, res.data ?? [])
      } catch {
        // Silent fail-open to original text
      } finally {
        for (const id of chunk) inFlightMap.value[`comment:${id}:${target}`] = false
      }
    }
  }

  async function requestPortalWelcome(baseTitle: string, baseDescription: string) {
    if (!import.meta.client || !localeEnabled.value) return
    const target = activeLocale.value
    if (target === portalOrg.value.multilingual.defaultLocale) return
    if (!baseTitle.trim() && !baseDescription.trim()) return

    const key = `portal_welcome:self:${target}`
    if (inFlightMap.value[key] || translations.value[key]) return

    inFlightMap.value[key] = true
    try {
      const res = await $fetch<{
        welcomeTranslation?: {
          locale: string
          sourceLocale: string | null
          welcomeTitle?: string
          welcomeDescription?: string
        } | null
      }>('/api/portal-identity', {
        query: { locale: target, translate: '1' },
      })
      const hit = res.welcomeTranslation
      if (hit && hit.locale === target) {
        translations.value[key] = {
          status: 'ready',
          sourceLocale: hit.sourceLocale,
          payload: {
            title: hit.welcomeTitle,
            content: hit.welcomeDescription,
          },
        }
      } else {
        translations.value[key] = { status: 'failed', sourceLocale: null }
      }
    } catch {
      // Silent fail-open
    } finally {
      inFlightMap.value[key] = false
    }
  }

  async function requestBoards(boards: HydratedBoardPayload[]) {
    if (!import.meta.client || !localeEnabled.value || !boards.length) return
    const target = activeLocale.value
    for (const b of boards) {
      if (b.translation) {
        translations.value[`board:${b.id}:${b.translation.locale}`] = {
          status: 'ready',
          sourceLocale: b.translation.sourceLocale,
          payload: {
            title: b.translation.name,
            content: b.translation.description ?? undefined,
          },
        }
      }
    }
    if (target === portalOrg.value.multilingual.defaultLocale) return
    const missing = boards.filter((b) => {
      if (b.locales?.[target]?.name?.trim()) return false
      const key = `board:${b.id}:${target}`
      return !inFlightMap.value[key] && !translations.value[key]
    })
    if (!missing.length) return

    for (const b of missing) inFlightMap.value[`board:${b.id}:${target}`] = true
    try {
      const res = await useApiFetch<{ data: HydratedBoardPayload[] }>('/api/boards', {
        query: { locale: target, translate: '1' },
      })
      const byId = new Map((res.data ?? []).map(b => [b.id, b]))
      for (const b of missing) {
        const hit = byId.get(b.id)?.translation
        const key = `board:${b.id}:${target}`
        if (hit && hit.locale === target) {
          translations.value[key] = {
            status: 'ready',
            sourceLocale: hit.sourceLocale,
            payload: {
              title: hit.name,
              content: hit.description ?? undefined,
            },
          }
        } else {
          translations.value[key] = { status: 'failed', sourceLocale: null }
        }
      }
    } catch {
      // Silent fail-open
    } finally {
      for (const b of missing) inFlightMap.value[`board:${b.id}:${target}`] = false
    }
  }

  function getEntry(entityType: 'post' | 'comment' | 'board' | 'portal_welcome', id: string) {
    return translations.value[`${entityType}:${id}:${activeLocale.value}`]
  }

  function getWelcome(baseTitle: string, baseDescription: string) {
    const entry = getEntry('portal_welcome', 'self')
    if (entry?.status !== 'ready') {
      return { welcomeTitle: baseTitle, welcomeDescription: baseDescription }
    }
    return {
      welcomeTitle: entry.payload?.title || baseTitle,
      welcomeDescription: entry.payload?.content || baseDescription,
    }
  }

  function getBoardName(boardId: string, fallbackName: string): string {
    const entry = getEntry('board', boardId)
    if (entry?.status === 'ready' && entry.payload?.title) {
      return entry.payload.title
    }
    return fallbackName
  }

  function isShowingOriginal(entityType: 'post' | 'comment', id: string) {
    return !!showOriginalMap.value[`${entityType}:${id}`]
  }

  function isTranslationRequested(entityType: 'post' | 'comment', id: string) {
    return Boolean(requestedPortalMap.value[`${entityType}:${id}:${activeLocale.value}`])
  }

  function toggleOriginal(entityType: 'post' | 'comment', id: string) {
    const key = `${entityType}:${id}`
    showOriginalMap.value[key] = !showOriginalMap.value[key]
  }

  function isShowingTranslation(
    entityType: 'post' | 'comment',
    id: string,
    original?: FeedbackOriginalFields | string,
  ): boolean {
    return shouldDisplayFeedbackTranslation(getEntry(entityType, id), {
      activeLocale: activeLocale.value,
      isDashboard: isDashboard.value,
      isRequested: isTranslationRequested(entityType, id),
      isShowingOriginal: isShowingOriginal(entityType, id),
      original,
    })
  }

  function canTranslate(
    entityType: 'post' | 'comment',
    id: string,
    original?: FeedbackOriginalFields | string,
  ): boolean {
    return canOfferFeedbackTranslation(getEntry(entityType, id), {
      activeLocale: activeLocale.value,
      localeEnabled: localeEnabled.value,
      original,
    })
  }

  async function translatePost(post: { id: string }) {
    const target = activeLocale.value
    requestedPortalMap.value[`post:${post.id}:${target}`] = true
    showOriginalMap.value[`post:${post.id}`] = false
    if (getEntry('post', post.id)?.status !== 'ready') {
      await requestBatch('post', [post.id], true)
    }
  }

  async function translatePostDetail(post: HydratedItemPayload & { slug: string }) {
    const target = activeLocale.value
    requestedPortalMap.value[`post:${post.id}:${target}`] = true
    showOriginalMap.value[`post:${post.id}`] = false
    const entry = getEntry('post', post.id)
    if (entry?.status !== 'ready' || entry.payload?.content === undefined) {
      await requestPostDetail(post)
    }
  }

  async function translateComment(postId: string, commentId: string) {
    const target = activeLocale.value
    requestedPortalMap.value[`comment:${commentId}:${target}`] = true
    showOriginalMap.value[`comment:${commentId}`] = false
    if (getEntry('comment', commentId)?.status !== 'ready') {
      await requestComments(postId, [commentId], true)
    }
  }

  function isTranslating(entityType: 'post' | 'comment', id: string, _originalText?: string): boolean {
    if (isShowingOriginal(entityType, id)) return false
    if (!isDashboard.value && !isTranslationRequested(entityType, id)) return false
    const key = `${entityType}:${id}:${activeLocale.value}`
    if (inFlightMap.value[key] || inFlightMap.value[`detail:${key}`]) return true
    const entry = translations.value[key]
    if (entry?.status === 'ready' || entry?.status === 'failed') return false
    return entry?.status === 'pending'
  }

  function hasTranslation(
    entityType: 'post' | 'comment',
    id: string,
    original?: FeedbackOriginalFields | string,
  ): boolean {
    return hasDistinctFeedbackTranslation(getEntry(entityType, id), activeLocale.value, original)
  }

  function formatBadgeLabel(
    entityType: 'post' | 'comment',
    id: string,
    original?: FeedbackOriginalFields | string,
  ): string | null {
    if (!isShowingTranslation(entityType, id, original)) return null
    const state = resolveFeedbackBadgeState(getEntry(entityType, id), {
      activeLocale: activeLocale.value,
      isShowingOriginal: false,
      original,
    })
    if (!state) return null
    if (!state.sourceLocale) return t('multilingual.feedback.translatedAuto')
    return t('multilingual.feedback.translatedFrom', { lang: formatLocaleDisplayName(state.sourceLocale, activeLocale.value) })
  }

  return {
    isDashboard,
    activeLocale,
    localeEnabled,
    targetLanguageLabel,
    seedFromSsr,
    requestBatch,
    requestPostDetail,
    requestComments,
    requestPortalWelcome,
    requestBoards,
    getEntry,
    getWelcome,
    getBoardName,
    isShowingOriginal,
    isTranslationRequested,
    isShowingTranslation,
    canTranslate,
    translatePost,
    translatePostDetail,
    translateComment,
    toggleOriginal,
    isTranslating,
    hasTranslation,
    formatBadgeLabel,
  }
}
