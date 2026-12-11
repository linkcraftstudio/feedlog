<script setup lang="ts">
import { editorLanguage } from '#layers/feedlog/shared/utils/editor-language'
import '~/assets/css/md-editor-preview.css'
import { resolveAttachmentUrl } from '~/utils/attachment'
import { toast } from 'vue-sonner'
import { normalizeLocale, SUPPORTED_LOCALES, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { detectEditorLocaleMismatch } from '~/utils/detect-editor-locale'
import { runConcurrentTranslateSync, type TranslateSyncProgress } from '~/utils/translate-sync'

interface ChangelogLocaleEntry {
  locale: string
  title: string
  content: string
  publishedTitle: string | null
  publishedContent: string | null
  status: string
  publishedAt: string | null
  updatedAt: string
}

interface ChangelogLocalesResponse {
  changelogId: string
  supportedLocales: LocaleCode[]
  locales: ChangelogLocaleEntry[]
}

interface LocaleDraft {
  title: string
  content: string
}

const props = defineProps<{
  changelogId?: string
}>()

const emit = defineEmits<{
  saved: [changelog: ChangelogAdminDetail]
  deleted: []
}>()

const { onUploadImg } = useUploadImg()
const { confirm } = useConfirmDialog()
const { t } = useI18n()
const localePath = useLocalePath()
const portalOrg = usePortalOrg()
const route = useRoute()
const { data: preferences } = await useFetch<{ locale: string | null }>('/api/me/preferences', { pick: ['locale'] })

const categoryLabel = computed<Record<string, string>>(() => ({
  new: t('changelog.category.new'),
  improved: t('changelog.category.improved'),
  fixed: t('changelog.category.fixed'),
}))

const isCreateMode = computed(() => !props.changelogId)
const loading = ref(false)
const saving = ref(false)
const publishing = ref(false)
const deleting = ref(false)
const syncing = ref(false)
const syncDialogOpen = ref(false)
const syncedReviewLocales = ref<LocaleCode[]>([])
const syncedSourceFingerprints = ref<Record<string, string>>({})

const localCategories = ref<ChangelogCategory[]>([])
const localHasCover = ref(false)
const localCoverUrl = ref<string | null>(null)
const localStatus = ref<string>('draft')
const localSlug = ref<string | null>(null)
const localPublishedAt = ref<string | null>(null)
const localesData = ref<ChangelogLocalesResponse | null>(null)

const drafts = ref<Record<string, LocaleDraft>>({})
const savedDrafts = ref<Record<string, LocaleDraft>>({})
const savedMeta = ref<{ categories: string; cover: string | null }>({ categories: '[]', cover: null })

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

function emptyDraft(): LocaleDraft {
  return { title: '', content: '' }
}

function ensureDraft(code: LocaleCode): LocaleDraft {
  if (!drafts.value[code]) drafts.value[code] = emptyDraft()
  return drafts.value[code]!
}

function resolveInitialLocale(): LocaleCode {
  const preferred = preferences.value?.locale ?? normalizeLocale(route.path.split('/')[1])
  return editorLanguage(route.query.contentLocale, preferred, portalOrg.value.multilingual.defaultLocale,
    enabledLocales.value, localesData.value?.locales ?? [])
}

const activeLocale = ref<LocaleCode>(resolveInitialLocale())
const showAiModal = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const dismissedMismatchKey = ref<string | null>(null)
const detectedMismatchLocale = ref<LocaleCode | null>(null)
let mismatchSeq = 0
let mismatchTimer: ReturnType<typeof setTimeout> | undefined
const leavingAfterWrite = ref(false)

function hydrateDrafts(fallbackDetail?: ChangelogAdminDetail | null, preserveActive = false) {
  const nextDrafts: Record<string, LocaleDraft> = {}
  const nextSaved: Record<string, LocaleDraft> = {}
  for (const code of enabledLocales.value) {
    nextDrafts[code] = emptyDraft()
    nextSaved[code] = emptyDraft()
  }
  for (const item of localesData.value?.locales ?? []) {
    const code = normalizeLocale(item.locale)
    if (!code) continue
    const entry = { title: item.title ?? '', content: item.content ?? '' }
    nextDrafts[code] = { ...entry }
    nextSaved[code] = { ...entry }
  }
  if (!localesData.value?.locales?.length && fallbackDetail) {
    const code = portalOrg.value.multilingual.defaultLocale
    const entry = { title: fallbackDetail.title ?? '', content: fallbackDetail.content ?? '' }
    nextDrafts[code] = { ...entry }
    nextSaved[code] = { ...entry }
  }
  drafts.value = nextDrafts
  savedDrafts.value = nextSaved
  syncedSourceFingerprints.value = {}
  savedMeta.value = {
    categories: JSON.stringify(localCategories.value),
    cover: localCoverUrl.value,
  }
  if (!preserveActive || !nextDrafts[activeLocale.value]) {
    activeLocale.value = resolveInitialLocale()
  }
  evaluateMismatch()
}

async function refreshLocales() {
  if (!props.changelogId) return
  try {
    localesData.value = await useApiFetch<ChangelogLocalesResponse>(`/api/admin/changelogs/${props.changelogId}/locales`)
  } catch {
    // Non-fatal
  }
}

const activeDraft = computed<LocaleDraft>(() => ensureDraft(activeLocale.value))
watch(activeLocale, () => {
  clearTimeout(mismatchTimer)
  dismissedMismatchKey.value = null
  detectedMismatchLocale.value = null
  evaluateMismatch()
})

if (props.changelogId) {
  loading.value = true
  try {
    const data = await useApiFetch<ChangelogAdminDetail>(`/api/admin/changelogs/${props.changelogId}`)
    localCategories.value = (data.categories ?? []) as ChangelogCategory[]
    localCoverUrl.value = data.cover
    localHasCover.value = !!data.cover
    localStatus.value = data.status
    localSlug.value = data.slug
    localPublishedAt.value = data.publishedAt
    await refreshLocales()
    hydrateDrafts(data, false)
  } catch {
    toast.error(t('changelog.editor.loadFailed'))
  } finally {
    loading.value = false
  }
} else {
  hydrateDrafts(null, false)
}

function isLocaleFilled(code: LocaleCode): boolean {
  const d = drafts.value[code]
  return Boolean(d && d.title.trim() && d.content.trim())
}

function isLocaleDirty(code: LocaleCode): boolean {
  const cur = drafts.value[code] ?? emptyDraft()
  const base = savedDrafts.value[code] ?? emptyDraft()
  return cur.title !== base.title || cur.content !== base.content
}

const dirtyLocaleCodes = computed<LocaleCode[]>(() =>
  availableLocales.value.filter(code => isLocaleDirty(code)),
)

const isDirty = computed(() =>
  dirtyLocaleCodes.value.length > 0
  || JSON.stringify(localCategories.value) !== savedMeta.value.categories
  || localCoverUrl.value !== savedMeta.value.cover,
)

const hasAnyFilledLocale = computed(() => availableLocales.value.some(code => isLocaleFilled(code)))

const isLive = computed(() => localStatus.value === 'published' || localStatus.value === 'needs_update')

const headerBadgeState = computed<'draft' | 'published' | 'needs_update'>(() => {
  if (localStatus.value === 'published' && isDirty.value) return 'needs_update'
  if (localStatus.value === 'published' || localStatus.value === 'needs_update') return localStatus.value
  return 'draft'
})

function draftFingerprint(code: LocaleCode): string {
  const d = drafts.value[code]
  return d ? JSON.stringify([d.title, d.content]) : ''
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
  && !publishing.value
  && !syncing.value
  && syncTargetOptions.value.length > 0
  && Boolean(activeDraft.value.title.trim() && activeDraft.value.content.trim())
  && (hasEmptySyncTarget.value || hasUnsyncedActiveChange.value),
)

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
    return { dot: 'bg-amber-500', label: t('multilingual.sync.stateUnsaved') }
  }
  if (isLocaleFilled(code)) {
    return { dot: 'bg-emerald-500', label: t('multilingual.sync.stateReady') }
  }
  return {
    dot: 'bg-muted-foreground/40 group-focus:bg-accent-foreground/60 group-data-[highlighted]:bg-accent-foreground/60',
    label: t('multilingual.sync.stateEmpty'),
  }
}

const coverUploading = ref(false)
const coverPreviewBlob = ref<string | null>(null)

async function handleFileChange(e: Event) {
  const target = e.target as HTMLInputElement
  if (!target.files || target.files.length === 0) return
  const file = target.files[0]!

  coverPreviewBlob.value = URL.createObjectURL(file)
  localHasCover.value = true
  coverUploading.value = true

  try {
    const formData = new FormData()
    formData.append('file', file)
    const result = await $fetch<{ key: string }>('/api/upload', {
      method: 'POST',
      body: formData,
    })
    localCoverUrl.value = result.key
    coverPreviewBlob.value = null
  } catch {
    localHasCover.value = false
    localCoverUrl.value = null
    coverPreviewBlob.value = null
  } finally {
    coverUploading.value = false
  }
}

function handleRemoveCover(e: Event) {
  e.stopPropagation()
  localHasCover.value = false
  localCoverUrl.value = null
  if (fileInput.value) fileInput.value.value = ''
}

const coverPreviewUrl = computed(() => coverPreviewBlob.value ?? resolveAttachmentUrl(localCoverUrl.value))

function triggerUpload() {
  if (fileInput.value) fileInput.value.click()
}

function toggleType(type: ChangelogCategory) {
  if (localCategories.value.includes(type)) {
    localCategories.value = localCategories.value.filter(c => c !== type)
  } else {
    localCategories.value.push(type)
  }
}

function typeToggleClass(type: ChangelogCategory, isActive: boolean) {
  if (!isActive) return 'border-border bg-background text-muted-foreground hover:bg-muted'
  if (type === 'new') return 'border-primary/25 bg-primary/10 text-primary'
  if (type === 'improved') return 'border-chart-2/25 bg-chart-2/10 text-chart-2'
  return 'border-success/25 bg-success/10 text-success'
}

function typeIcon(type: ChangelogCategory) {
  if (type === 'new') return 'lucide:sparkles'
  if (type === 'improved') return 'lucide:zap'
  return 'lucide:wrench'
}

function statusLabel(status: string) {
  return t(`changelog.admin.status.${status}`)
}

function validateBeforePersist(): boolean {
  for (const code of availableLocales.value) {
    const d = drafts.value[code]
    if (!d) continue
    const hasTitle = d.title.trim().length > 0
    const hasContent = d.content.trim().length > 0
    if (hasTitle !== hasContent) {
      activeLocale.value = code
      toast.error(t('multilingual.sync.incompleteLocale', { lang: localeNativeName(code) }))
      return false
    }
  }
  if (!hasAnyFilledLocale.value) {
    toast.error(t('changelog.editor.titleContentRequired'))
    return false
  }
  return true
}

function buildPayload() {
  const locales: Record<string, { title: string; content: string }> = {}
  for (const code of availableLocales.value) {
    const d = drafts.value[code]
    if (!d) continue
    const base = savedDrafts.value[code]
    const filled = Boolean(d.title.trim() && d.content.trim())
    const wasFilled = Boolean(base?.title.trim() || base?.content.trim())
    if (filled || wasFilled) {
      locales[code] = { title: d.title.trim(), content: d.content }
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
    content: primary.content,
    locales,
    categories: localCategories.value,
    cover: localCoverUrl.value,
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
    const { applied, failed } = await runConcurrentTranslateSync({
      sourceLocale,
      targetLocales,
      format: 'markdown',
      maxLengths: { title: 70 },
      fields: {
        title: activeDraft.value.title.trim(),
        content: activeDraft.value.content,
      },
      onProgress: (p) => {
        syncProgress.value = p
      },
      onLocaleSuccess: (norm, translated) => {
        drafts.value[norm] = {
          title: translated.title ?? '',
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

async function handleSave(): Promise<ChangelogAdminDetail | null> {
  if (!validateBeforePersist()) return null
  saving.value = true
  try {
    const body = buildPayload()
    let data: ChangelogAdminDetail
    if (isCreateMode.value) {
      data = await useApiFetch<ChangelogAdminDetail>('/api/admin/changelogs', { method: 'POST', body })
    } else {
      data = await useApiFetch<ChangelogAdminDetail>(`/api/admin/changelogs/${props.changelogId}`, { method: 'PATCH', body })
    }
    localStatus.value = data.status
    localSlug.value = data.slug
    if (!isCreateMode.value) {
      await refreshLocales()
      hydrateDrafts(data, true)
    } else {
      leavingAfterWrite.value = true
    }
    syncedReviewLocales.value = []
    toast.success(t('changelog.editor.saveSuccess'))
    emit('saved', data)
    if (isCreateMode.value) await router.replace({ path: localePath(`/dashboard/changelog/${data.id}`), query: { contentLocale: activeLocale.value } })
    return data
  } catch (e: unknown) {
    toast.error((e as { data?: { message?: string } })?.data?.message || t('changelog.editor.saveFailed'))
    return null
  } finally {
    saving.value = false
  }
}

async function handlePublish() {
  if (!validateBeforePersist()) return
  publishing.value = true
  try {
    let targetId = props.changelogId
    if (isCreateMode.value) {
      const created = await useApiFetch<ChangelogAdminDetail>('/api/admin/changelogs', {
        method: 'POST',
        body: buildPayload(),
      })
      targetId = created.id
    } else if (isDirty.value) {
      await useApiFetch<ChangelogAdminDetail>(`/api/admin/changelogs/${props.changelogId}`, {
        method: 'PATCH',
        body: buildPayload(),
      })
    }
    const published = await useApiFetch<ChangelogAdminDetail>(`/api/admin/changelogs/${targetId}/publish`, {
      method: 'POST',
    })
    localStatus.value = published.status
    localSlug.value = published.slug
    localPublishedAt.value = published.publishedAt
    if (!isCreateMode.value) {
      await refreshLocales()
      hydrateDrafts(published, true)
    } else {
      leavingAfterWrite.value = true
    }
    syncedReviewLocales.value = []
    toast.success(t('changelog.editor.publishSuccess'))
    emit('saved', published)
    if (isCreateMode.value) await router.replace({ path: localePath(`/dashboard/changelog/${published.id}`), query: { contentLocale: activeLocale.value } })
  } catch (e: unknown) {
    toast.error((e as { data?: { message?: string } })?.data?.message || t('changelog.editor.publishFailed'))
  } finally {
    publishing.value = false
  }
}

async function handleUnpublish() {
  if (!props.changelogId || !isLive.value) return
  const ok = await confirm({
    title: t('changelog.editor.unpublishTitle'),
    description: t('changelog.editor.unpublishBody'),
    confirmText: t('help.admin.unpublish'),
    cancelText: t('common.cancel'),
  })
  if (!ok) return
  publishing.value = true
  try {
    const updated = await useApiFetch<ChangelogAdminDetail>(`/api/admin/changelogs/${props.changelogId}/unpublish`, {
      method: 'POST',
    })
    localStatus.value = updated.status
    localPublishedAt.value = updated.publishedAt
    await refreshLocales()
    hydrateDrafts(updated, true)
    toast.success(t('changelog.editor.unpublishSuccess'))
    emit('saved', updated)
  } catch (e: unknown) {
    toast.error((e as { data?: { message?: string } })?.data?.message || t('changelog.editor.saveFailed'))
  } finally {
    publishing.value = false
  }
}

async function handleDelete() {
  if (!props.changelogId) return
  const ok = await confirm({
    title: t('changelog.editor.deleteTitle'),
    description: t('changelog.editor.deleteDescription'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  })
  if (!ok) return
  deleting.value = true
  try {
    await useApiFetch(`/api/admin/changelogs/${props.changelogId}`, { method: 'DELETE' })
    leavingAfterWrite.value = true
    toast.success(t('changelog.editor.deleteSuccess'))
    emit('deleted')
  } catch {
    toast.error(t('changelog.editor.deleteFailed'))
  } finally {
    deleting.value = false
  }
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (!isDirty.value || leavingAfterWrite.value) return
  e.preventDefault()
  e.returnValue = ''
}
onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload))

const router = useRouter()
let removeGuard: (() => void) | null = null

onMounted(() => {
  removeGuard = router.beforeEach(async () => {
    if (!isDirty.value || leavingAfterWrite.value) return true
    return await confirm({
      title: t('changelog.editor.unsavedTitle'),
      description: t('changelog.editor.unsavedDescription'),
      confirmText: t('changelog.editor.leave'),
      cancelText: t('changelog.editor.stay'),
      variant: 'destructive',
    })
  })
})

onBeforeUnmount(() => {
  removeGuard?.()
  clearTimeout(mismatchTimer)
})

function handleAiApply(result: ChangelogAiResult) {
  activeDraft.value.title = result.title
  activeDraft.value.content = result.content
  localCategories.value = result.categories as ChangelogCategory[]
  showAiModal.value = false
}
</script>

<template>
  <div v-if="loading" class="flex items-center justify-center py-16">
    <div class="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
  </div>

  <div v-else class="flex h-full min-h-0 flex-col bg-background">
    <header class="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-6 py-3">
      <div class="flex flex-wrap items-center gap-4">
        <NuxtLink
          :to="localePath('/dashboard/changelog')"
          class="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <Icon name="lucide:arrow-left" size="16" />
          {{ $t('changelog.editor.back') }}
        </NuxtLink>
        <div class="h-4 w-px bg-border" />
        <div v-if="!isCreateMode" class="flex items-center gap-2 text-sm font-medium text-foreground/80">
          <Icon
            :name="headerBadgeState === 'published' ? 'lucide:check-circle-2' : 'lucide:clock'"
            size="16"
            :class="headerBadgeState === 'published' ? 'text-success' : headerBadgeState === 'needs_update' ? 'text-amber-500' : 'text-muted-foreground'"
          />
          {{ statusLabel(headerBadgeState) }}
        </div>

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

        <a
          v-if="isLive && localSlug"
          :href="`/changelog/${localSlug}`"
          target="_blank"
          class="inline-flex items-center gap-1 text-sm font-medium text-primary transition-colors hover:text-primary/80"
        >
          {{ $t('changelog.editor.view') }}
          <Icon name="lucide:external-link" size="14" />
        </a>
      </div>

      <div class="ml-auto flex flex-wrap items-center justify-end gap-2.5">
        <button
          v-if="!isCreateMode"
          type="button"
          class="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:border-destructive hover:bg-destructive hover:text-destructive-foreground disabled:opacity-50"
          :title="$t('common.delete')"
          :disabled="deleting || saving || publishing || syncing"
          @click="handleDelete"
        >
          <Icon name="lucide:trash-2" size="16" />
        </button>

        <button
          v-if="syncTargetOptions.length > 0"
          type="button"
          data-testid="changelog-translate-sync-btn"
          class="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-sm font-semibold text-foreground shadow-sm transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!canTranslateSync"
          @click="syncDialogOpen = true"
        >
          <Icon :name="syncing ? 'lucide:loader-2' : 'lucide:sparkles'" size="14" :class="syncing ? 'animate-spin' : (canTranslateSync ? 'text-primary' : 'text-muted-foreground')" />
          {{ syncing ? $t('multilingual.sync.syncing') : $t('multilingual.sync.btn') }}
        </button>

        <button
          v-if="!isCreateMode && isLive"
          type="button"
          class="inline-flex h-9 items-center rounded-lg border border-border bg-background px-3 text-sm font-semibold text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
          :disabled="saving || publishing || syncing"
          @click="handleUnpublish"
        >
          {{ $t('help.admin.unpublish') }}
        </button>

        <button
          type="button"
          class="inline-flex h-9 items-center gap-2 rounded-lg border border-border bg-background px-4 text-sm font-semibold text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
          :disabled="saving || publishing || syncing || coverUploading || (!isCreateMode && !isDirty)"
          @click="handleSave"
        >
          <Icon v-if="saving" name="lucide:loader-2" size="14" class="animate-spin" />
          <Icon v-else name="lucide:save" size="14" />
          {{ $t('help.admin.editor.saveDraft') }}
        </button>

        <button
          type="button"
          class="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-50"
          :disabled="publishing || saving || syncing || coverUploading || !hasAnyFilledLocale"
          @click="handlePublish"
        >
          <Icon v-if="publishing" name="lucide:loader-2" size="14" class="animate-spin" />
          <Icon v-else name="lucide:send" size="14" />
          {{ isLive ? $t('multilingual.editor.publishChanges') : $t('changelog.editor.publish') }}
        </button>
      </div>
    </header>

    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto bg-muted/10 lg:flex-row lg:overflow-hidden">
      <div class="flex w-full shrink-0 flex-col gap-6 border-b border-border p-6 lg:w-[400px] lg:overflow-y-auto lg:border-b-0 lg:border-r xl:w-[460px]">
        <h2 class="shrink-0 text-xl font-bold text-foreground">{{ $t('changelog.editor.details') }}</h2>

        <section class="shrink-0 rounded-xl border border-border bg-card p-5 shadow-sm">
          <h3 class="mb-3 text-sm font-semibold text-foreground">{{ $t('changelog.editor.featuredImage') }}</h3>
          <div class="relative">
            <button
              class="group flex h-28 w-full flex-col items-center justify-center gap-2.5 rounded-lg border-2 border-dashed border-border bg-muted/30 transition-colors hover:border-primary/50 hover:bg-muted/50"
              @click="triggerUpload"
            >
              <template v-if="localHasCover && (localCoverUrl || coverPreviewBlob)">
                <img :src="coverPreviewUrl!" class="absolute inset-0 h-full w-full rounded-lg object-cover" :alt="$t('a11y.coverImage')">
                <div v-if="coverUploading" class="absolute inset-0 flex flex-col items-center justify-center rounded-lg bg-black/50">
                  <div class="h-6 w-6 animate-spin rounded-full border-2 border-white border-t-transparent" />
                  <span class="mt-2 text-xs font-medium text-white">{{ $t('changelog.editor.uploading') }}</span>
                </div>
                <div v-else class="absolute inset-0 flex flex-col items-center justify-center rounded-lg bg-black/40 opacity-0 transition-opacity group-hover:opacity-100">
                  <div class="flex h-10 w-10 items-center justify-center rounded-full bg-background/90 shadow-sm">
                    <Icon name="lucide:upload-cloud" size="18" class="text-foreground" />
                  </div>
                  <span class="mt-2 text-xs font-medium text-white">{{ $t('changelog.editor.clickReplace') }}</span>
                </div>
              </template>
              <template v-else>
                <div class="flex h-10 w-10 items-center justify-center rounded-full bg-background shadow-sm transition-colors group-hover:bg-card">
                  <Icon name="lucide:upload-cloud" size="20" class="text-muted-foreground" />
                </div>
                <span class="text-xs font-medium text-muted-foreground group-hover:text-foreground">
                  {{ $t('changelog.editor.clickUpload') }}
                </span>
                <span class="text-[11px] text-muted-foreground/60">
                  {{ $t('changelog.editor.coverHint') }}
                </span>
              </template>
            </button>
            <button
              v-if="localHasCover"
              type="button"
              class="absolute right-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-black/50 text-white transition-colors hover:bg-black/70"
              @click="handleRemoveCover"
            >
              <Icon name="lucide:x" size="14" />
            </button>
            <input
              ref="fileInput"
              type="file"
              accept="image/*"
              class="hidden"
              @change="handleFileChange"
            >
          </div>
        </section>

        <section class="shrink-0 rounded-xl border border-border bg-card p-5 shadow-sm">
          <div class="grid gap-6">
            <div>
              <label class="mb-2 block text-sm font-semibold text-foreground">{{ $t('changelog.editor.titleLabel') }}</label>
              <input
                v-model="activeDraft.title"
                maxlength="70"
                :placeholder="$t('changelog.editor.titlePlaceholder')"
                class="h-10 w-full rounded-lg border border-border bg-muted/30 px-3 text-sm outline-none transition-colors focus:border-primary focus:bg-background focus:ring-1 focus:ring-primary/30"
              >
            </div>
            <div>
              <label class="mb-2 block text-sm font-semibold text-foreground">{{ $t('changelog.editor.types') }}</label>
              <div class="flex flex-wrap gap-2">
                <button
                  v-for="type in (['new', 'improved', 'fixed'] as ChangelogCategory[])"
                  :key="type"
                  class="inline-flex h-8 items-center gap-1.5 rounded-full border px-4 text-xs font-bold capitalize transition-colors"
                  :class="typeToggleClass(type, localCategories.includes(type))"
                  @click="toggleType(type)"
                >
                  <Icon :name="typeIcon(type)" size="12" />
                  {{ categoryLabel[type] ?? type }}
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>

      <div class="flex min-h-[480px] min-w-0 flex-1 flex-col p-6 lg:min-h-0 lg:pb-6">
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
          :busy="saving || publishing || syncing"
          @switch="handleSwitchMismatchLocale"
          @dismiss="dismissMismatchBanner"
        />

        <div class="mb-4 flex shrink-0 items-center justify-between">
          <h2 class="text-xl font-bold text-foreground">{{ $t('changelog.editor.content') }}</h2>
        </div>

        <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ClientOnly>
            <div class="editor-preview-styled min-h-0 flex-1 overflow-hidden [&_.md-editor]:rounded-lg [&_.md-editor]:border-transparent [&_.md-editor]:shadow-[0_0_0_1px_rgba(0,0,0,0.08)] dark:[&_.md-editor]:shadow-[0_0_0_1px_rgba(255,255,255,0.1)]">
              <ThemedMdEditor
                v-model="activeDraft.content"
                :placeholder="$t('changelog.editor.contentPlaceholder')"
                :preview="false"
                :max-length="20000"
                :footers="['markdownTotal']"
                :toolbars="['bold', 'italic', 'strikeThrough', '-', 'title', 'unorderedList', 'orderedList', '-', 'link', 'image', 'code', 'codeRow', 'table', '-', 'previewOnly', '=', 0]"
                style="height: 100%"
                @on-upload-img="onUploadImg"
              >
                <template #defToolbars>
                  <button type="button" :title="$t('changelog.editor.aiWrite')" @click="showAiModal = true">
                    <div class="inline-flex h-7 items-center gap-1.5 rounded-md border border-purple-200 bg-purple-50 px-2.5 text-xs font-bold text-purple-600 transition-colors hover:bg-purple-100 dark:border-purple-500/30 dark:bg-purple-500/20 dark:text-purple-400">
                      <Icon name="lucide:wand-2" size="14" />
                      {{ $t('changelog.editor.aiWrite') }}
                    </div>
                  </button>
                </template>
              </ThemedMdEditor>
            </div>
          </ClientOnly>
        </div>
      </div>
    </div>
  </div>

  <ChangelogAiModal
    :open="showAiModal"
    @apply="handleAiApply"
    @close="showAiModal = false"
  />

  <TranslateSyncDialog
    v-model:open="syncDialogOpen"
    :from-locale="activeLocale"
    :targets="syncTargetOptions"
    :syncing="syncing"
    :progress="syncProgress"
    ui-source="changelog"
    @confirm="handleTranslateSync"
  />
</template>
