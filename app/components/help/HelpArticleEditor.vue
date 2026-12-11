<script setup lang="ts">
import { editorLanguage } from '#layers/feedlog/shared/utils/editor-language'
import { onClickOutside, onKeyStroke } from '@vueuse/core'
import { toast } from 'vue-sonner'
import type { HelpArticleStatus, HelpCollectionIcon } from '#layers/feedlog/shared/constants/help'
import { normalizeLocale, SUPPORTED_LOCALES, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { detectEditorLocaleMismatch } from '~/utils/detect-editor-locale'
import { runConcurrentTranslateSync, type TranslateSyncProgress } from '~/utils/translate-sync'
import '~/assets/css/help-article.css'
import type { HelpIndexStatus } from '#layers/feedlog/shared/types/help-index'

interface ArticleDetail {
  id: string
  shortId: string
  slug: string
  title: string
  description: string | null
  content: string
  aiEnabled: boolean
  indexStatus: HelpIndexStatus | null
  status: HelpArticleStatus
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  collection: { id: string; name: string; visible: boolean }
}

interface ArticleLocaleEntry {
  locale: string
  title: string
  description: string | null
  content: string
  publishedTitle: string | null
  publishedDescription: string | null
  publishedContent: string | null
  status: string
  publishedAt: string | null
  updatedAt: string
}

interface LocalesResponse {
  articleId: string
  supportedLocales: LocaleCode[]
  locales: ArticleLocaleEntry[]
}

interface CollectionOption {
  id: string
  name: string
  icon: HelpCollectionIcon
  visible: boolean
}

interface LocaleDraft {
  title: string
  description: string
  content: string
}

const TITLE_MAX_LENGTH = 200

const props = defineProps<{ articleId?: string; collectionId?: string }>()

const { t, locale } = useI18n()
const { confirm } = useConfirmDialog()
const { onUploadImg } = useUploadImg()
const router = useRouter()
const localePath = useLocalePath()
const portalOrg = usePortalOrg()
const route = useRoute()
const { data: preferences } = await useFetch<{ locale: string | null }>('/api/me/preferences', { pick: ['locale'] })

const id = computed(() => props.articleId ?? '')
const isNew = computed(() => !props.articleId)

const { data: article, refresh, error: loadError, status: loadStatus } = await useFetch<ArticleDetail>(() => `/api/admin/help/articles/${id.value}`, {
  immediate: !isNew.value,
})

const { data: localesData, refresh: refreshLocales } = await useFetch<LocalesResponse>(() => `/api/admin/help/articles/${id.value}/locales`, {
  immediate: !isNew.value,
})

watch(isNew, (value) => {
  if (!value) {
    refresh()
    refreshLocales()
  }
})

const { data: indexState, refresh: refreshIndex } = await useFetch<{ status: HelpIndexStatus; enabled: boolean; errorCode: string | null }>(() => `/api/admin/help/articles/${id.value}/index-status`, { immediate: !isNew.value })
let indexPoll: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  indexPoll = setInterval(() => {
    if (id.value && indexState.value?.enabled && indexState.value.status === 'indexing') refreshIndex()
  }, 5000)
})
onBeforeUnmount(() => {
  clearInterval(indexPoll)
  clearTimeout(mismatchTimer)
})

const { data: collectionsData } = await useFetch<{ data: CollectionOption[] }>('/api/admin/help/collections', {
  query: { flat: 1 },
})
const collections = computed(() => collectionsData.value?.data ?? [])

const enabledLocales = computed<LocaleCode[]>(() => {
  const fromApi = localesData.value?.supportedLocales
  if (fromApi?.length) return fromApi
  return portalOrg.value.multilingual.supportedLocales
})

const availableLocales = computed<LocaleCode[]>(() => {
  const set = new Set<LocaleCode>(enabledLocales.value)
  for (const item of localesData.value?.locales ?? []) {
    const code = normalizeLocale(item.locale)
    if (code) set.add(code)
  }
  for (const key of Object.keys(drafts.value)) {
    const code = normalizeLocale(key)
    if (code) set.add(code)
  }
  if (!set.size) set.add(portalOrg.value.multilingual.defaultLocale)
  return [...set]
})

function resolveInitialLocale(): LocaleCode {
  const preferred = preferences.value?.locale ?? normalizeLocale(route.path.split('/')[1])
  return editorLanguage(route.query.contentLocale, preferred, portalOrg.value.multilingual.defaultLocale,
    enabledLocales.value, localesData.value?.locales ?? [])
}

const activeLocale = ref<LocaleCode>(resolveInitialLocale())
const drafts = ref<Record<string, LocaleDraft>>({})
const savedDrafts = ref<Record<string, LocaleDraft>>({})
const aiEnabled = ref(true)
const draftCollectionId = ref(props.collectionId ?? '')
const saving = ref(false)
const syncing = ref(false)
const syncDialogOpen = ref(false)
const syncedReviewLocales = ref<LocaleCode[]>([])
const syncedSourceFingerprints = ref<Record<string, string>>({})
const titleInput = ref<HTMLInputElement | null>(null)
const bodyField = ref<HTMLElement | null>(null)
const errors = reactive({ title: false, content: false })
const pickerOpen = ref(false)
const pickerRef = ref<HTMLElement | null>(null)
onClickOutside(pickerRef, () => { pickerOpen.value = false })
onKeyStroke('Escape', () => { pickerOpen.value = false; previewOpen.value = false })
const previewOpen = ref(false)
const leavingAfterWrite = ref(false)
const dismissedMismatchKey = ref<string | null>(null)
const detectedMismatchLocale = ref<LocaleCode | null>(null)
let mismatchSeq = 0
let mismatchTimer: ReturnType<typeof setTimeout> | undefined

function emptyDraft(): LocaleDraft {
  return { title: '', description: '', content: '' }
}

function ensureDraft(code: LocaleCode): LocaleDraft {
  if (!drafts.value[code]) drafts.value[code] = emptyDraft()
  return drafts.value[code]!
}

function hydrateFromServer(preserveActive = false) {
  const nextDrafts: Record<string, LocaleDraft> = {}
  const nextSaved: Record<string, LocaleDraft> = {}

  for (const code of enabledLocales.value) {
    nextDrafts[code] = emptyDraft()
    nextSaved[code] = emptyDraft()
  }

  if (!isNew.value) {
    aiEnabled.value = article.value?.aiEnabled ?? true
    for (const item of localesData.value?.locales ?? []) {
      const code = normalizeLocale(item.locale)
      if (!code) continue
      const entry: LocaleDraft = {
        title: item.title ?? '',
        description: item.description ?? '',
        content: item.content ?? '',
      }
      nextDrafts[code] = { ...entry }
      nextSaved[code] = { ...entry }
    }
    if (!localesData.value?.locales?.length && article.value) {
      const code = portalOrg.value.multilingual.defaultLocale
      const entry: LocaleDraft = {
        title: article.value.title ?? '',
        description: article.value.description ?? '',
        content: article.value.content ?? '',
      }
      nextDrafts[code] = { ...entry }
      nextSaved[code] = { ...entry }
    }
  } else {
    aiEnabled.value = true
  }

  drafts.value = nextDrafts
  savedDrafts.value = nextSaved
  syncedSourceFingerprints.value = {}
  if (!preserveActive || !nextDrafts[activeLocale.value]) {
    activeLocale.value = resolveInitialLocale()
  }
  evaluateMismatch()
}

hydrateFromServer(false)
watch(() => [article.value?.id, localesData.value?.articleId, localesData.value?.locales.length] as const, () => {
  if (!dirty.value) hydrateFromServer(true)
})

const activeDraft = computed<LocaleDraft>(() => ensureDraft(activeLocale.value))
watch(() => activeDraft.value.title, () => { errors.title = false })
watch(() => activeDraft.value.content, () => { errors.content = false })
watch(activeLocale, () => {
  clearTimeout(mismatchTimer)
  dismissedMismatchKey.value = null
  detectedMismatchLocale.value = null
  evaluateMismatch()
})

function isLocaleFilled(code: LocaleCode): boolean {
  const d = drafts.value[code]
  return Boolean(d && d.title.trim() && d.content.trim())
}

function isLocaleDirty(code: LocaleCode): boolean {
  const cur = drafts.value[code] ?? emptyDraft()
  const base = savedDrafts.value[code] ?? emptyDraft()
  return cur.title !== base.title || cur.description !== base.description || cur.content !== base.content
}

const dirtyLocaleCodes = computed<LocaleCode[]>(() =>
  availableLocales.value.filter(code => isLocaleDirty(code)),
)

const dirty = computed(() => {
  if (dirtyLocaleCodes.value.length > 0) return true
  if (!isNew.value && aiEnabled.value !== (article.value?.aiEnabled ?? true)) return true
  return false
})

const hasUnpublishedSavedChanges = computed(() => {
  if (article.value?.status !== 'published') return false
  for (const item of localesData.value?.locales ?? []) {
    const filled = Boolean(item.title.trim() && item.content.trim())
    if (item.status !== 'published' && filled) return true
    if (item.status === 'published') {
      if (
        item.title !== (item.publishedTitle ?? '')
        || (item.description ?? '') !== (item.publishedDescription ?? '')
        || item.content !== (item.publishedContent ?? '')
      ) return true
    }
  }
  return false
})

const hasAnyFilledLocale = computed(() => availableLocales.value.some(code => isLocaleFilled(code)))

const canSaveDraft = computed(() => {
  if (saving.value || syncing.value) return false
  if (isNew.value) return hasAnyFilledLocale.value
  return dirty.value
})

const canPublish = computed(() => {
  if (saving.value || syncing.value || !hasAnyFilledLocale.value) return false
  if (article.value?.status === 'published') {
    return dirty.value || hasUnpublishedSavedChanges.value || (indexState.value?.enabled && ['not_indexed', 'failed'].includes(indexState.value.status))
  }
  return true
})

function draftFingerprint(code: LocaleCode): string {
  const d = drafts.value[code]
  return d ? JSON.stringify([d.title, d.description, d.content]) : ''
}

const syncTargetOptions = computed(() =>
  availableLocales.value
    .filter(code => code !== activeLocale.value)
    .map(code => ({
      code,
      hasContent: Boolean(drafts.value[code]?.title.trim() || drafts.value[code]?.content.trim()),
    })),
)

const hasEmptySyncTarget = computed(() =>
  syncTargetOptions.value.some(opt => !opt.hasContent),
)

const hasUnsyncedActiveChange = computed(() =>
  isLocaleDirty(activeLocale.value)
  && draftFingerprint(activeLocale.value) !== syncedSourceFingerprints.value[activeLocale.value],
)

const canTranslateSync = computed(() =>
  !saving.value
  && !syncing.value
  && syncTargetOptions.value.length > 0
  && Boolean(activeDraft.value.title.trim() && activeDraft.value.content.trim())
  && (hasEmptySyncTarget.value || hasUnsyncedActiveChange.value),
)

const headerStatus = computed<HelpArticleStatus | 'needs_update'>(() => {
  if (!article.value) return 'draft'
  if (article.value.status === 'published' && (dirty.value || hasUnpublishedSavedChanges.value)) {
    return 'needs_update'
  }
  return article.value.status
})

async function evaluateMismatch() {
  if (import.meta.server) return
  const current = activeLocale.value
  const currentDraft = drafts.value[current]
  const title = currentDraft?.title ?? ''
  const content = currentDraft?.content ?? ''
  if (!title.trim() && !content.trim()) {
    mismatchSeq++
    detectedMismatchLocale.value = null
    return
  }
  if (detectedMismatchLocale.value) {
    const latched = detectedMismatchLocale.value
    const targetDraft = drafts.value[latched]
    const targetFilled = Boolean(targetDraft && (targetDraft.title.trim() || targetDraft.content.trim()))
    if (
      latched === current
      || !availableLocales.value.includes(latched)
      || dismissedMismatchKey.value === `${current}->${latched}`
      || targetFilled
    ) {
      detectedMismatchLocale.value = null
    } else {
      return
    }
  }
  const seq = ++mismatchSeq
  const glossary = resolveBrandGlossary(portalOrg.value.name, portalOrg.value.multilingual.glossary)
  const detected = await detectEditorLocaleMismatch(current, title, content, glossary)
  if (seq !== mismatchSeq || activeLocale.value !== current) return
  if (!detected || detected === current || !availableLocales.value.includes(detected)) return
  if (dismissedMismatchKey.value === `${current}->${detected}`) return
  const targetDraft = drafts.value[detected]
  if (targetDraft && (targetDraft.title.trim() || targetDraft.content.trim())) return
  detectedMismatchLocale.value = detected
}

watch(
  () => [activeDraft.value.title, activeDraft.value.content] as const,
  ([title, content]) => {
    if (!title.trim() && !content.trim()) {
      clearTimeout(mismatchTimer)
      mismatchSeq++
      detectedMismatchLocale.value = null
      return
    }
    clearTimeout(mismatchTimer)
    mismatchTimer = setTimeout(() => { void evaluateMismatch() }, 1200)
  },
)

watch(
  () => {
    const target = detectedMismatchLocale.value
    const d = target ? drafts.value[target] : undefined
    return Boolean(d && (d.title.trim() || d.content.trim()))
  },
  (filled) => {
    if (filled) detectedMismatchLocale.value = null
  },
)

function dismissMismatchBanner() {
  if (detectedMismatchLocale.value) {
    dismissedMismatchKey.value = `${activeLocale.value}->${detectedMismatchLocale.value}`
  }
  detectedMismatchLocale.value = null
}

function handleSwitchMismatchLocale(nextLocale: LocaleCode) {
  clearTimeout(mismatchTimer)
  detectedMismatchLocale.value = null
  const current = { ...activeDraft.value }
  drafts.value[nextLocale] = current
  drafts.value[activeLocale.value] = emptyDraft()
  activeLocale.value = nextLocale
}

function selectActiveLocale(next: LocaleCode) {
  ensureDraft(next)
  activeLocale.value = next
}

function localeNativeName(code: string) {
  return SUPPORTED_LOCALES.find(l => l.code === code)?.name ?? code
}

function localeItemDisplay(code: LocaleCode) {
  if (isLocaleDirty(code)) {
    return {
      dot: 'bg-amber-500',
      label: t('multilingual.sync.stateUnsaved'),
    }
  }
  if (isLocaleFilled(code)) {
    return {
      dot: 'bg-emerald-500',
      label: t('multilingual.sync.stateReady'),
    }
  }
  return {
    dot: 'bg-muted-foreground/40 group-focus:bg-accent-foreground/60 group-data-[highlighted]:bg-accent-foreground/60',
    label: t('multilingual.sync.stateEmpty'),
  }
}

const collection = computed(() => isNew.value
  ? collections.value.find(c => c.id === draftCollectionId.value)
  : article.value?.collection)
const articleUrl = computed(() => article.value ? `/help/${article.value.shortId}-${article.value.slug}` : '')

watch(collections, (list) => {
  if (isNew.value && !draftCollectionId.value) draftCollectionId.value = list[0]?.id ?? ''
}, { immediate: true })

function formatStamp(iso: string | null | undefined) {
  if (!iso) return '—'
  return new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
}

function validateBeforePersist(): boolean {
  // Reject half-filled locales (title without content or vice versa) so no silent data loss occurs
  for (const code of availableLocales.value) {
    const d = drafts.value[code]
    if (!d) continue
    const hasTitle = d.title.trim().length > 0
    const hasContent = d.content.trim().length > 0
    if (hasTitle !== hasContent) {
      activeLocale.value = code
      errors.title = !hasTitle
      errors.content = !hasContent
      toast.error(t('multilingual.sync.incompleteLocale', { lang: localeNativeName(code) }))
      if (!hasTitle) titleInput.value?.focus()
      else bodyField.value?.querySelector('textarea')?.focus()
      return false
    }
  }

  if (!hasAnyFilledLocale.value) {
    errors.title = !activeDraft.value.title.trim()
    errors.content = !activeDraft.value.content.trim()
    if (errors.title) titleInput.value?.focus()
    else bodyField.value?.querySelector('textarea')?.focus()
    return false
  }
  return true
}

function buildLocalesPayload() {
  const locales: Record<string, { title: string; description: string | null; content: string }> = {}
  for (const code of availableLocales.value) {
    const d = drafts.value[code]
    if (!d) continue
    const base = savedDrafts.value[code]
    const filled = Boolean(d.title.trim() && d.content.trim())
    const wasFilled = Boolean(base?.title.trim() || base?.content.trim())
    if (filled || wasFilled) {
      locales[code] = {
        title: d.title.trim(),
        description: d.description.trim() || null,
        content: d.content,
      }
    }
  }
  const preferredOrder: LocaleCode[] = [
    portalOrg.value.multilingual.defaultLocale,
    activeLocale.value,
    ...availableLocales.value,
  ]
  const primaryLocale = preferredOrder.find(code => isLocaleFilled(code)) ?? activeLocale.value
  const primary = drafts.value[primaryLocale] ?? activeDraft.value
  return {
    title: primary.title.trim(),
    description: primary.description.trim() || null,
    content: primary.content,
    locales,
  }
}

const syncProgress = ref<TranslateSyncProgress | null>(null)

async function handleTranslateSync(targetLocales: LocaleCode[]) {
  if (!canTranslateSync.value || !targetLocales.length) return
  syncing.value = true
  syncProgress.value = null
  const sourceLocale = activeLocale.value
  const sourceFingerprint = draftFingerprint(sourceLocale)
  try {
    const desc = activeDraft.value.description.trim()
    const { applied, failed } = await runConcurrentTranslateSync({
      sourceLocale,
      targetLocales,
      format: 'markdown',
      maxLengths: { title: 200, description: 300 },
      fields: {
        title: activeDraft.value.title.trim(),
        ...(desc ? { description: desc } : {}),
        content: activeDraft.value.content,
      },
      onProgress: (p) => {
        syncProgress.value = p
      },
      onLocaleSuccess: (norm, translated) => {
        drafts.value[norm] = {
          title: translated.title ?? '',
          description: translated.description ?? '',
          content: translated.content ?? '',
        }
        syncedSourceFingerprints.value[norm] = draftFingerprint(norm)
      },
    })
    syncDialogOpen.value = false
    if (applied.length) {
      syncedReviewLocales.value = applied
      syncedSourceFingerprints.value[sourceLocale] = sourceFingerprint
      toast.success(t('multilingual.sync.syncedToast', { count: applied.length }))
    }
    if (failed.length) {
      toast.error(t('multilingual.sync.partialFailed', { count: failed.length }))
    }
  } catch (e) {
    toast.error((e as { data?: { message?: string } }).data?.message || t('multilingual.sync.failed'))
  } finally {
    syncing.value = false
    syncProgress.value = null
  }
}

async function persist(publish: boolean) {
  if (saving.value || syncing.value) return
  if (!validateBeforePersist()) return
  const payload = buildLocalesPayload()

  if (isNew.value) {
    if (!draftCollectionId.value) {
      toast.error(t('help.admin.newArticleDisabledHint'))
      return
    }
    saving.value = true
    try {
      const created = await $fetch<ArticleDetail>('/api/admin/help/articles', {
        method: 'POST',
        body: {
          collectionId: draftCollectionId.value,
          title: payload.title,
          description: payload.description,
          content: payload.content,
          locales: payload.locales,
          publish,
          aiEnabled: aiEnabled.value,
        },
      })
      syncedReviewLocales.value = []
      toast.success(publish ? t('help.admin.editor.publishSuccess') : t('help.admin.editor.saved'))
      leavingAfterWrite.value = true
      await router.replace({ path: localePath(`/dashboard/help/${created.id}`), query: { contentLocale: activeLocale.value } })
    } catch (e) {
      toast.error((e as { data?: { message?: string } }).data?.message || t('help.admin.editor.saveFailed'))
    } finally {
      saving.value = false
    }
    return
  }

  saving.value = true
  try {
    const saved = await $fetch<ArticleDetail>(`/api/admin/help/articles/${id.value}`, {
      method: 'PATCH',
      body: {
        title: payload.title,
        description: payload.description,
        content: payload.content,
        locales: payload.locales,
        aiEnabled: aiEnabled.value,
        publish,
        ...(publish ? { status: 'published' } : {}),
      },
    })
    article.value = saved
    if (indexState.value) indexState.value = { ...indexState.value, enabled: saved.indexStatus !== null, status: saved.indexStatus ?? 'not_indexed' }
    await refreshLocales()
    hydrateFromServer(true)
    syncedReviewLocales.value = []
    toast.success(publish ? t('help.admin.editor.publishSuccess') : t('help.admin.editor.saved'))
  } catch (e) {
    toast.error((e as { data?: { message?: string } }).data?.message || t('help.admin.editor.saveFailed'))
  } finally {
    saving.value = false
  }
}

async function handleUnpublish() {
  if (saving.value || syncing.value || !article.value || article.value.status !== 'published') return
  const ok = await confirm({
    title: t('help.admin.editor.unpublishTitle'),
    description: t('help.admin.editor.unpublishBody'),
    confirmText: t('help.admin.unpublish'),
    cancelText: t('common.cancel'),
  })
  if (!ok) return
  saving.value = true
  try {
    article.value = await $fetch<ArticleDetail>(`/api/admin/help/articles/${id.value}`, {
      method: 'PATCH',
      body: { status: 'archived' },
    })
    await refreshLocales()
    hydrateFromServer(true)
    toast.success(t('help.admin.editor.saved'))
  } catch (e) {
    toast.error((e as { data?: { message?: string } }).data?.message || t('help.admin.editor.saveFailed'))
  } finally {
    saving.value = false
  }
}

async function handlePublishClick() {
  if (saving.value || syncing.value) return
  if (!validateBeforePersist()) return
  if (article.value?.status !== 'published') {
    const ok = await confirm({
      title: t('help.admin.publishTitle'),
      description: t('help.admin.editor.publishBody'),
      confirmText: t('help.admin.publish'),
      cancelText: t('common.cancel'),
    })
    if (!ok) return
  }
  await persist(true)
}

onKeyStroke('s', (event) => {
  if (!(event.ctrlKey || event.metaKey)) return
  event.preventDefault()
  if (canSaveDraft.value) void persist(false)
})

async function pickCollection(collectionId: string) {
  if (saving.value) return
  pickerOpen.value = false
  if (isNew.value) {
    draftCollectionId.value = collectionId
    return
  }
  if (collectionId === collection.value?.id) return
  saving.value = true
  try {
    article.value = await $fetch<ArticleDetail>(`/api/admin/help/articles/${id.value}`, {
      method: 'PATCH',
      body: { collectionId },
    })
  } catch (e) {
    toast.error((e as { data?: { message?: string } }).data?.message || t('help.admin.editor.saveFailed'))
  } finally {
    saving.value = false
  }
}

async function removeArticle() {
  if (saving.value || !article.value) return
  const ok = await confirm({
    title: t('help.admin.editor.deleteTitle', { title: article.value.title }),
    description: t('help.admin.editor.deleteDescription'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  })
  if (!ok) return

  saving.value = true
  try {
    await $fetch(`/api/admin/help/articles/${id.value}`, { method: 'DELETE' })
    toast.success(t('help.admin.editor.deleted'))
    leavingAfterWrite.value = true
    await router.push(localePath('/dashboard/help'))
  } catch (e) {
    toast.error((e as { data?: { message?: string } }).data?.message || t('help.admin.editor.deleteFailed'))
  } finally {
    saving.value = false
  }
}

async function copyUrl() {
  await navigator.clipboard.writeText(`${location.origin}${articleUrl.value}`)
  toast.success(t('help.admin.editor.copied'))
}

onBeforeRouteLeave(async () => {
  if (leavingAfterWrite.value) return true
  if (!dirty.value) return true
  return await confirm({
    title: t('help.admin.editor.leaveTitle'),
    description: t('help.admin.editor.leaveBody'),
    confirmText: t('help.admin.editor.leaveDiscard'),
    cancelText: t('help.admin.editor.leaveKeep'),
    variant: 'destructive',
  })
})

function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value || leavingAfterWrite.value) return
  event.preventDefault()
  event.returnValue = ''
}
onMounted(() => window.addEventListener('beforeunload', warnBeforeUnload))
onBeforeUnmount(() => window.removeEventListener('beforeunload', warnBeforeUnload))

function goBack() {
  router.push(localePath('/dashboard/help'))
}
</script>

<template>
  <div v-if="article || isNew" class="flex h-full min-h-0 flex-col">
    <header class="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-6 py-3">
      <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" data-testid="help-editor-back" class="inline-flex items-center gap-2 text-xs font-bold text-muted-foreground hover:text-foreground" @click="goBack">
          <Icon name="lucide:arrow-left" size="16" />
          {{ $t('help.admin.editor.back') }}
        </button>
        <div class="h-4 w-px bg-border" />
        <HelpStatusBadge v-if="article" :status="headerStatus" />
        <HelpIndexStatusBadge v-if="article?.status === 'published' && indexState?.enabled && indexState.status !== 'ready'" :status="indexState.status" />

        <Select :model-value="activeLocale" @update:model-value="selectActiveLocale(String($event) as LocaleCode)">
          <SelectTrigger
            size="sm"
            :aria-label="$t('multilingual.editor.writingLanguage')"
            class="h-8 gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-semibold focus-visible:border-border focus-visible:ring-0"
          >
            <Icon name="lucide:globe" size="13" class="shrink-0 text-primary" />
            <span>{{ localeNativeName(activeLocale) }}</span>
            <span v-if="dirtyLocaleCodes.length" class="size-1.5 shrink-0 rounded-full bg-amber-500" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="code in availableLocales" :key="code" :value="code">
              <span class="inline-flex items-center gap-2">
                <span class="size-1.5 shrink-0 rounded-full" :class="localeItemDisplay(code).dot" />
                <span>{{ localeNativeName(code) }}</span>
                <span class="text-[11px] text-muted-foreground group-focus:text-accent-foreground/80 group-data-[highlighted]:text-accent-foreground/80">
                  {{ localeItemDisplay(code).label }}
                </span>
              </span>
            </SelectItem>
          </SelectContent>
        </Select>

        <span
          class="text-xs"
          :class="dirty ? 'font-bold text-[var(--accent)]' : 'font-medium text-muted-foreground'"
        >
          {{ !article
            ? $t('help.admin.editor.notSaved')
            : dirty
              ? $t('help.admin.editor.unsaved')
              : $t('help.admin.editor.lastSaved', { at: formatStamp(article.updatedAt) }) }}
        </span>
      </div>

      <div class="ml-auto flex flex-wrap items-center justify-end gap-2">
        <button
          v-if="article"
          type="button"
          class="inline-flex h-9 items-center gap-1.5 rounded-2xl border border-destructive/40 px-3 text-xs font-bold text-destructive hover:bg-destructive/10 disabled:opacity-50"
          :disabled="saving || syncing"
          @click="removeArticle"
        >
          <Icon name="lucide:trash-2" size="14" />
          {{ $t('help.admin.editor.delete') }}
        </button>

        <button
          type="button"
          class="inline-flex h-9 items-center gap-2 rounded-2xl border border-border bg-background px-3 text-xs font-bold text-muted-foreground hover:text-foreground"
          @click="previewOpen = true"
        >
          <Icon name="lucide:eye" size="16" />
          {{ $t('help.admin.editor.preview') }}
        </button>

        <button
          v-if="syncTargetOptions.length > 0"
          type="button"
          data-testid="help-translate-sync-btn"
          class="inline-flex h-9 items-center gap-1.5 rounded-2xl border border-border bg-background px-3 text-xs font-bold text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!canTranslateSync"
          @click="syncDialogOpen = true"
        >
          <Icon :name="syncing ? 'lucide:loader-2' : 'lucide:sparkles'" size="14" :class="syncing ? 'animate-spin' : (canTranslateSync ? 'text-primary' : 'text-muted-foreground')" />
          {{ syncing ? $t('multilingual.sync.syncing') : $t('multilingual.sync.btn') }}
        </button>

        <button
          v-if="article?.status === 'published'"
          type="button"
          class="inline-flex h-9 items-center rounded-2xl border border-border bg-background px-3 text-xs font-bold text-muted-foreground hover:text-foreground disabled:opacity-50"
          :disabled="saving || syncing"
          @click="handleUnpublish"
        >
          {{ $t('help.admin.unpublish') }}
        </button>

        <button
          type="button"
          class="inline-flex h-9 items-center gap-1.5 rounded-2xl border border-border bg-background px-3 text-xs font-bold text-muted-foreground hover:text-foreground disabled:opacity-50"
          :disabled="!canSaveDraft"
          @click="persist(false)"
        >
          <Icon name="lucide:save" size="15" />
          {{ saving ? $t('help.admin.editor.saving') : $t('help.admin.editor.saveDraft') }}
        </button>

        <button
          type="button"
          class="inline-flex h-9 items-center gap-1.5 rounded-2xl border border-primary bg-primary px-4 text-xs font-bold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          :disabled="!canPublish"
          @click="handlePublishClick"
        >
          <Icon name="lucide:send" size="14" />
          {{ saving
            ? $t('help.admin.editor.saving')
            : article?.status === 'published'
              ? $t('multilingual.editor.publishChanges')
              : $t('help.admin.publish') }}
        </button>
      </div>
    </header>

    <div class="flex min-h-0 flex-1 flex-col overflow-auto lg:flex-row lg:overflow-hidden">
      <div class="help-editor-workspace min-w-0 flex-1 px-5 py-5 lg:overflow-auto lg:px-8 lg:py-6">
        <div class="help-editor-form mx-auto w-full max-w-[1280px]">
          <p v-if="isNew && !collections.length" class="mb-4 text-sm text-destructive">{{ $t('help.admin.newArticleDisabledHint') }}</p>

          <!-- Review bar after Translate & sync (in-memory only until Save / Publish) -->
          <div
            v-if="syncedReviewLocales.length"
            class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3.5 py-2.5 text-xs"
          >
            <div class="flex flex-wrap items-center gap-2">
              <Icon name="lucide:sparkles" size="14" class="shrink-0 text-primary" />
              <span class="font-medium text-foreground">{{ $t('multilingual.sync.reviewHint') }}</span>
              <div class="flex flex-wrap items-center gap-1">
                <button
                  v-for="code in syncedReviewLocales"
                  :key="code"
                  type="button"
                  class="rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors"
                  :class="activeLocale === code
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-foreground hover:border-primary/50'"
                  @click="selectActiveLocale(code)"
                >
                  {{ localeNativeName(code) }}
                </button>
              </div>
            </div>
            <button
              type="button"
              class="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
              @click="syncedReviewLocales = []"
            >
              <Icon name="lucide:x" size="13" />
            </button>
          </div>

          <LocaleMismatchBanner
            :selected-locale="activeLocale"
            :detected-locale="detectedMismatchLocale"
            :busy="saving || syncing"
            @switch="handleSwitchMismatchLocale"
            @dismiss="dismissMismatchBanner"
          />

          <p class="mb-1.5 text-[11px] font-bold uppercase leading-[17px] tracking-[.05em] text-muted-foreground">
            {{ $t('help.admin.editor.title') }}<span aria-hidden="true" class="ml-0.5 text-destructive">*</span>
          </p>
          <input
            ref="titleInput"
            v-model="activeDraft.title"
            :aria-label="$t('help.admin.editor.title')"
            :aria-invalid="errors.title"
            aria-describedby="help-title-error"
            :disabled="saving"
            type="text"
            required
            :maxlength="TITLE_MAX_LENGTH"
            class="w-full border-0 border-b border-border bg-transparent pb-3 text-[26px] font-bold leading-[34px]! tracking-[-.01em] outline-none"
            :placeholder="$t('help.admin.editor.titlePlaceholder')"
          >

          <p v-if="errors.title" id="help-title-error" role="alert" class="mt-2 text-xs text-destructive">{{ $t('help.admin.editor.titleRequired') }}</p>
          <p class="mt-1 text-right text-xs text-muted-foreground">{{ activeDraft.title.length }} / {{ TITLE_MAX_LENGTH }}</p>

          <p class="mb-1.5 mt-3 text-[11px] font-bold uppercase leading-[17px] tracking-[.05em] text-muted-foreground">{{ $t('help.admin.editor.description') }}</p>
          <textarea
            v-model="activeDraft.description"
            :aria-label="$t('help.admin.editor.description')"
            :disabled="saving"
            maxlength="300"
            class="min-h-[44px] w-full resize-none border-0 border-b border-border bg-transparent pb-3 text-sm leading-[22px] outline-none"
            :placeholder="$t('help.admin.editor.descriptionPlaceholder')"
          />

          <p class="mt-1 text-right text-xs text-muted-foreground">{{ activeDraft.description.length }} / 300</p>
          <p class="mb-2.5 mt-3 text-[11px] font-bold uppercase leading-[17px] tracking-[.05em] text-muted-foreground">
            {{ $t('help.admin.editor.body') }}<span aria-hidden="true" class="ml-0.5 text-destructive">*</span>
          </p>
          <div ref="bodyField" class="help-editor-body help-article-styled">
            <ClientOnly>
              <ThemedMdEditor
                v-model="activeDraft.content"
                :read-only="saving"
                :language="locale"
                :placeholder="$t('help.admin.editor.bodyPlaceholder')"
                :preview="false"
                :footers="['markdownTotal']"
                :toolbars="['bold', 'italic', 'strikeThrough', '-', 'title', 'unorderedList', 'orderedList', '-', 'link', 'image', 'code', 'codeRow', 'table', '=', 0]"
                class="help-editor-input"
                @on-upload-img="onUploadImg"
              />
            </ClientOnly>
            <p v-if="errors.content" role="alert" class="mt-2 text-xs text-destructive">{{ $t('help.admin.editor.contentRequired') }}</p>
          </div>
        </div>
      </div>

      <aside class="flex w-full shrink-0 flex-col gap-[22px] border-t border-border bg-card px-5 py-6 lg:w-[300px] lg:basis-[300px] lg:overflow-auto lg:border-l lg:border-t-0">
        <div>
          <p class="mb-1.5 text-[11px] font-bold uppercase leading-[17px] tracking-[.05em] text-muted-foreground">{{ $t('help.admin.editor.collection') }}</p>
          <div ref="pickerRef" class="relative">
            <div
              class="flex h-9 cursor-pointer items-center justify-between rounded-lg border border-border bg-card px-3 text-[13px] font-semibold leading-[18px]"
              @click="pickerOpen = !pickerOpen"
            >
              {{ collection?.name }}
              <Icon name="lucide:chevron-down" size="14" class="text-muted-foreground" />
            </div>
            <div v-if="pickerOpen" class="absolute inset-x-0 top-10 z-20 overflow-hidden rounded-lg border border-border bg-card shadow-[0_12px_32px_rgba(0,0,0,.12)]">
              <div
                v-for="option in collections"
                :key="option.id"
                class="flex cursor-pointer items-center gap-2.5 px-3 py-[9px] hover:bg-secondary"
                @click="pickCollection(option.id)"
              >
                <span class="flex text-primary"><Icon :name="`lucide:${option.icon}`" size="15" /></span>
                <span class="min-w-0 flex-1 truncate text-[13px] font-semibold">{{ option.name }}</span>
                <Icon v-if="option.id === collection?.id" name="lucide:check" size="14" class="text-primary" />
              </div>
            </div>
          </div>
        </div>

        <div class="flex items-start gap-3 rounded-md border border-border bg-background px-3.5 py-3">
          <div class="min-w-0 flex-1">
            <label for="allow-ai" class="text-[13px] font-bold leading-[18px]">{{ $t('help.admin.aiUsage') }}</label>
            <p class="mt-0.5 text-xs leading-[17px] text-muted-foreground">{{ $t('help.admin.aiUsageHint') }}</p>
          </div>
          <Switch id="allow-ai" v-model="aiEnabled" :disabled="saving" />
        </div>

        <div>
          <p class="mb-1.5 text-[11px] font-bold uppercase leading-[17px] tracking-[.05em] text-muted-foreground">{{ $t('help.admin.editor.details') }}</p>
          <div class="flex justify-between py-1 text-xs">
            <span class="text-muted-foreground">{{ $t('help.admin.editor.created') }}</span>
            <b>{{ article ? formatStamp(article.createdAt) : '—' }}</b>
          </div>
          <div class="flex justify-between py-1 text-xs">
            <span class="text-muted-foreground">{{ $t('help.admin.editor.updated') }}</span>
            <b>{{ article ? formatStamp(article.updatedAt) : '—' }}</b>
          </div>
          <div class="mt-2.5 flex justify-between py-1 text-xs">
            <span class="text-muted-foreground">{{ $t('help.admin.editor.articleUrl') }}</span>
          </div>
          <p v-if="isNew" class="mt-1.5 text-[11px] leading-4 text-muted-foreground">{{ $t('help.admin.editor.urlPending') }}</p>
          <p v-else-if="article?.status !== 'published'" class="mt-1.5 text-xs text-muted-foreground">{{ $t('help.admin.editor.linkNotPublic') }}</p>
          <div v-if="!isNew" class="mt-1.5 flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1.5">
            <code class="min-w-0 flex-1 truncate text-[11px]">{{ articleUrl }}</code>
            <button type="button" class="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground" @click="copyUrl">
              <Icon name="lucide:link" size="13" />
            </button>
          </div>
        </div>
      </aside>
    </div>

    <div v-if="previewOpen" class="fixed inset-0 z-[60] flex justify-center bg-[rgba(40,40,40,.3)] pt-9" @click="previewOpen = false">
      <div class="flex max-h-full w-[1080px] max-w-full flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border bg-background" @click.stop>
        <div class="flex h-[46px] shrink-0 items-center justify-between border-b border-border bg-card px-5">
          <span class="flex items-center gap-2 text-xs font-bold leading-4 text-muted-foreground">
            <Icon name="lucide:eye" size="14" />
            {{ $t('help.admin.editor.previewHeader') }} · {{ localeNativeName(activeLocale) }}
          </span>
          <button type="button" class="flex h-[26px] w-[26px] items-center justify-center rounded text-muted-foreground hover:bg-secondary" @click="previewOpen = false">
            <Icon name="lucide:x" size="15" />
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto px-8 pt-7">
          <div class="mx-auto max-w-[720px]">
            <h1 class="mb-2.5 text-[30px] font-bold leading-[38px]! tracking-[-.02em]">{{ activeDraft.title }}</h1>
            <p v-if="activeDraft.description" class="mb-5 text-base leading-[26px] text-muted-foreground">{{ activeDraft.description }}</p>
            <hr class="mb-6 border-border">
            <ClientOnly>
              <div class="help-article-styled">
                <ThemedMdPreview :model-value="activeDraft.content" />
              </div>
            </ClientOnly>
          </div>
        </div>
      </div>
    </div>

    <TranslateSyncDialog
      v-model:open="syncDialogOpen"
      :from-locale="activeLocale"
      :targets="syncTargetOptions"
      :syncing="syncing"
      :progress="syncProgress"
      ui-source="help_article"
      @confirm="handleTranslateSync"
    />
  </div>
  <div v-else class="flex h-full flex-col items-center justify-center gap-3 p-6" role="status">
    <Icon v-if="loadStatus === 'pending'" name="lucide:loader-2" class="animate-spin" />
    <template v-else-if="loadError">
      <p>{{ $t('help.admin.editor.loadFailed') }}</p>
      <Button variant="outline" @click="refresh()">{{ $t('help.admin.editor.retryLoad') }}</Button>
    </template>
  </div>
</template>

<style scoped>
.help-editor-body {
  display: flex;
  flex-direction: column;
  height: clamp(280px, 55dvh, 520px);
}

.help-editor-input {
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
}

@media (min-width: 1024px) {
  .help-editor-form {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .help-editor-form > * {
    flex-shrink: 0;
  }

  .help-editor-body {
    flex: 1 0 280px;
    height: auto;
    min-height: 280px;
    max-height: 1200px;
  }
}
</style>
