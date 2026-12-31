<script setup lang="ts">
import { toast } from 'vue-sonner'
import { handoffNotice as customerNoticeKind, isSystemHandoffReason, type SystemEventPart } from '#layers/feedlog/shared/inbox/state'
import type { Content } from '#layers/feedlog/shared/agent/content'
import {
  formatLocaleDisplayName,
  normalizeLocale,
  type LocaleCode,
} from '#layers/feedlog/shared/constants/locales'
import InboxStatusBadge from '#layers/feedlog/app/components/inbox/StatusBadge.vue'
import InboxCustomerDetails from '#layers/feedlog/app/components/inbox/CustomerDetails.vue'
import InboxQueueNav from '#layers/feedlog/app/components/inbox/QueueNav.vue'
import InboxRowMenu from '#layers/feedlog/app/components/inbox/RowMenu.vue'
import InboxComposer from '#layers/feedlog/app/components/inbox/Composer.vue'
import InboxLinkFeedbackModal from '#layers/feedlog/app/components/inbox/LinkFeedbackModal.vue'
import { INBOX_STATUS_FILTERS, inboxStatusFilter, type InboxStatusFilter } from '#layers/feedlog/app/composables/useInboxStatus'
import {
  deriveConversationCustomerLocale,
  hasLanguageAction,
  hasWorkingTranslation,
  resolveMessageLanguageState,
  showsWorkingTranslation,
} from '#layers/feedlog/shared/utils/inbox-message-translation'
import { applyLocalizedSamplePrefix } from '#layers/feedlog/shared/utils/sample-prefix'
import { selectFallbackWindowBatches, selectWindowedBatches, type WindowedElementRect } from '#layers/feedlog/app/utils/viewport-window'
import type {
  InboxBatchResult,
  InboxConversation,
  InboxCustomer,
  InboxDetail,
  InboxCommandResult,
  InboxMember,
  InboxMentionItem,
  InboxNoteResult,
  InboxQueue,
  InboxSort,
  EmailResult,
} from '#layers/feedlog/shared/inbox/types'

definePageMeta({ layout: 'dashboard', middleware: 'admin' })
const { t, te, locale } = useI18n()
const { data: session } = useAuthSession()
const org = useOrgContext()
const { confirm } = useConfirmDialog()
const { authorName } = useAuthorDisplay()
const time = useConversationTime()
const route = useRoute()
const router = useRouter()
const localePath = useLocalePath()

const { canAccessInbox } = usePermission(
  computed(() => undefined),
  'post',
)
const {
  mineOpenCount,
  unassignedOpenCount,
  unreadMentionCount,
  hasUnreadMention,
  refresh: refreshBadge,
  isUnread,
  markRead,
  markMentionReadLocal,
} = useInboxBadge()

const currentUserId = computed(() => session.value?.user.id ?? '')
const portalOrg = usePortalOrg()

// Incoming auto-translation defaults to on until the member disables it in the message menu.
const memberPref = reactive<{
  locale: LocaleCode | null
  autoTranslateIncoming: boolean
  autoTranslateReplies: boolean
}>({
  locale: null,
  autoTranslateIncoming: true,
  autoTranslateReplies: false,
})

const preferencesLoaded = ref(false)
const workingLocale = computed<LocaleCode>(() =>
  memberPref.locale ?? normalizeLocale(route.path.split('/')[1]) ?? portalOrg.value.multilingual.defaultLocale,
)

watch(workingLocale, () => {
  failedAutoTranslateKeys.clear()
  failedPreviewKeys.clear()
  void refreshList()
  if (selected.value) void loadDetail(selected.value, false, true)
  else void autoTranslateVisibleItems()
})

async function loadMemberPreferences() {
  try {
    const res = await useApiFetch<{
      locale?: string | null
      inbox_translation?: { auto_translate_incoming?: boolean; auto_translate_replies?: boolean }
    }>('/api/me/preferences')
    memberPref.locale = normalizeLocale(res.locale) ?? null
    memberPref.autoTranslateIncoming = res.inbox_translation?.auto_translate_incoming ?? true
    memberPref.autoTranslateReplies = res.inbox_translation?.auto_translate_replies ?? false
  } catch {
    // Continue using the default preferences when the request fails.
  } finally {
    preferencesLoaded.value = true
    void autoTranslateVisibleItems()
    void autoTranslateListPreviews()
  }
}

onMounted(() => { void loadMemberPreferences() })

const translatingItemIds = reactive(new Set<string>())
const showAllOriginals = ref(false)
const threadTranslationAction = computed(() => t(threadShowsTranslations.value
  ? 'multilingual.inbox.showOriginals'
  : 'multilingual.feedback.showTranslation'))
const toggledOriginalIds = reactive(new Set<string>())

function toggleSetItem(set: Set<string>, id: string) {
  if (set.has(id)) set.delete(id)
  else set.add(id)
}

function toggleShowAllOriginals() {
  showAllOriginals.value = threadShowsTranslations.value
  toggledOriginalIds.clear()
  if (!showAllOriginals.value) {
    for (const item of visibleItems.value.filter(itemHasWorkingVersion)) manualTranslatedIds.add(item.id)
  }
}

function isShowingOriginal(itemId: string): boolean {
  return showAllOriginals.value ? !toggledOriginalIds.has(itemId) : toggledOriginalIds.has(itemId)
}

function itemPlainText(item: { content: Content }): string {
  return item.content.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map(p => p.text)
    .join('\n')
}

function localeName(code: string | null | undefined) {
  return formatLocaleDisplayName(code, locale.value)
}

async function toggleAutoTranslateIncoming(enabled: boolean) {
  const prev = memberPref.autoTranslateIncoming
  memberPref.autoTranslateIncoming = enabled
  try {
    await useApiFetch('/api/me/preferences', {
      method: 'PATCH',
      body: { inbox_translation: { auto_translate_incoming: enabled } },
    })
    if (enabled) {
      void autoTranslateVisibleItems()
      void autoTranslateListPreviews()
    }
  } catch {
    memberPref.autoTranslateIncoming = prev
    toast.error(t('inbox.operationFailed'))
  }
}

async function toggleAutoTranslateReplies(enabled: boolean) {
  const prev = memberPref.autoTranslateReplies
  memberPref.autoTranslateReplies = enabled
  try {
    await useApiFetch('/api/me/preferences', {
      method: 'PATCH',
      body: { inbox_translation: { auto_translate_replies: enabled } },
    })
  } catch {
    memberPref.autoTranslateReplies = prev
    toast.error(t('inbox.operationFailed'))
  }
}

function itemHasWorkingVersion(item: InboxDetail['items'][number]): boolean {
  return hasWorkingTranslation(item, workingLocale.value)
}

function itemHasLanguageMenu(item: InboxDetail['items'][number]) {
  return hasLanguageAction(item, workingLocale.value, itemPlainText(item))
}

function itemLanguageState(item: InboxDetail['items'][number]) {
  return resolveMessageLanguageState(item, {
    workingLocale: workingLocale.value,
    plainText: itemPlainText(item),
    isShowingOriginal: isShowingOriginal(item.id),
    autoTranslateIncoming: memberPref.autoTranslateIncoming,
    isManuallyTranslated: manualTranslatedIds.has(item.id),
  })
}

function itemLangLabelText(item: InboxDetail['items'][number]): string {
  const state = itemLanguageState(item)
  if (state.kind === 'none') return ''
  if (state.kind === 'showing_translation') {
    const srcLang = localeName(state.sourceLocale)
    return srcLang
      ? t('multilingual.inbox.translatedFrom', { lang: srcLang })
      : t('multilingual.feedback.translatedAuto')
  }
  return t('multilingual.inbox.translateTo', { lang: localeName(state.targetLocale) })
}

function itemLangMenuText(item: InboxDetail['items'][number]): string {
  const state = itemLanguageState(item)
  if (state.kind === 'none') return ''
  if (state.kind === 'showing_translation') {
    return t('multilingual.inbox.viewOriginal')
  }
  return t('multilingual.inbox.translateTo', { lang: localeName(state.targetLocale) })
}

function toggleItemLanguageQuick(item: InboxDetail['items'][number]) {
  if (itemHasWorkingVersion(item)) {
    if (!itemShowsTranslation(item)) {
      manualTranslatedIds.add(item.id)
      if (isShowingOriginal(item.id)) toggleSetItem(toggledOriginalIds, item.id)
    } else toggleSetItem(toggledOriginalIds, item.id)
  } else if (!translatingItemIds.has(item.id)) {
    void translateItem(item.id, true)
  }
}

function itemShowsTranslation(item: InboxDetail['items'][number]) {
  return showsWorkingTranslation(item, {
    workingLocale: workingLocale.value,
    isShowingOriginal: isShowingOriginal(item.id),
    autoTranslateIncoming: memberPref.autoTranslateIncoming,
    isManuallyTranslated: manualTranslatedIds.has(item.id),
  })
}

const manualTranslatedIds = reactive(new Set<string>())

function partsToPreview(parts: Content['parts']): string | null {
  const clean = parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map(p => p.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return null
  return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean
}

function rowPreviewText(row: InboxConversation): string {
  if (memberPref.autoTranslateIncoming && row.translatedPreview) {
    const previewLocale = row.translatedPreviewLocale ?? workingLocale.value
    return applyLocalizedSamplePrefix(row.previewText, row.translatedPreview, previewLocale, 140)
  }
  return row.previewText || row.title || t('inbox.title')
}

const failedPreviewKeys = new Set<string>()
const translatingPreviewKeys = reactive(new Set<string>())
const failedAutoTranslateKeys = new Set<string>()
let timelineTranslateTimer: ReturnType<typeof setTimeout> | undefined
let listTranslateTimer: ReturnType<typeof setTimeout> | undefined

function scheduleTimelineWindowTranslate() {
  clearTimeout(timelineTranslateTimer)
  timelineTranslateTimer = setTimeout(() => {
    void autoTranslateVisibleItems()
  }, 180)
}

function scheduleListPreviewTranslate() {
  clearTimeout(listTranslateTimer)
  listTranslateTimer = setTimeout(() => {
    void autoTranslateListPreviews()
  }, 180)
}

function handleTimelineScroll() {
  reportRead()
  scheduleTimelineWindowTranslate()
}

function measureWindowElements(
  container: HTMLElement | null,
  selector: string,
  idAttr: string,
  eligibleIds: Set<string>,
): { rects: WindowedElementRect[]; viewportHeight: number } {
  if (!container || !container.clientHeight) {
    return { rects: [], viewportHeight: 0 }
  }
  const containerRect = container.getBoundingClientRect()
  const rects: WindowedElementRect[] = []
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    const id = el.getAttribute(idAttr)
    if (!id || !eligibleIds.has(id)) continue
    const r = el.getBoundingClientRect()
    rects.push({
      id,
      relTop: r.top - containerRect.top,
      relBottom: r.bottom - containerRect.top,
    })
  }
  return { rects, viewportHeight: container.clientHeight }
}

async function translateConversationItemsBatch(convId: string, itemIds: string[], targetLocale: string) {
  const chunks: string[][] = []
  for (let i = 0; i < itemIds.length; i += 20) {
    chunks.push(itemIds.slice(i, i + 20))
  }
  const byId = new Map<string, NonNullable<InboxDetail['items'][number]['translation']>>()
  let customerLocaleUpdate: string | null = null
  await Promise.all(chunks.map(async (chunk) => {
    const res = await useApiFetch<InboxDetail>(`/api/admin/inbox/conversations/${convId}`, {
      query: {
        locale: targetLocale,
        translate: '1',
        itemIds: chunk.join(','),
      },
    })
    if (res.conversation?.customerLocale) {
      customerLocaleUpdate = res.conversation.customerLocale
    }
    for (const item of res.items ?? []) {
      if (item.translation) byId.set(item.id, item.translation)
    }
  }))
  return { byId, customerLocaleUpdate }
}

async function translateItem(itemId: string, manual = false) {
  const convId = selected.value
  if (!convId || translatingItemIds.has(itemId)) return
  translatingItemIds.add(itemId)
  if (manual) {
    manualTranslatedIds.add(itemId)
    if (isShowingOriginal(itemId)) toggleSetItem(toggledOriginalIds, itemId)
  }
  const targetLocale = workingLocale.value
  failedAutoTranslateKeys.delete(`${convId}:${itemId}:${targetLocale}`)
  try {
    const { byId, customerLocaleUpdate } = await translateConversationItemsBatch(convId, [itemId], targetLocale)
    const hit = byId.get(itemId)
    if (!hit) {
      if (manual) toast.error(t('multilingual.sync.failed'))
      return
    }
    if (workingLocale.value !== targetLocale) return
    if (detail.value && detail.value.conversation.id === convId) {
      const target = detail.value.items.find(i => i.id === itemId)
      if (target) {
        target.translation = hit
      }
      if (customerLocaleUpdate) {
        detail.value.conversation.customerLocale = customerLocaleUpdate
      }
    }
    const listRow = rows.value.find(r => r.id === convId)
    if (listRow && listRow.latestItemId === itemId && workingLocale.value === targetLocale) {
      const preview = partsToPreview(hit.translatedParts)
      if (preview) {
        listRow.translatedPreview = preview
        listRow.translatedPreviewLocale = targetLocale
      }
    }
  } catch {
    toast.error(t('inbox.operationFailed'))
  } finally {
    translatingItemIds.delete(itemId)
  }
}

async function autoTranslateVisibleItems() {
  const convId = selected.value
  if (!preferencesLoaded.value || !memberPref.autoTranslateIncoming || !detail.value || !convId) return
  const targetLocale = workingLocale.value
  const eligibleIds: string[] = []
  for (const item of detail.value.items) {
    if (item.authorType !== 'customer' && item.authorType !== 'staff' && item.authorType !== 'agent') continue
    if (item.translation?.locale === targetLocale) continue
    if (translatingItemIds.has(item.id)) continue
    if (failedAutoTranslateKeys.has(`${convId}:${item.id}:${targetLocale}`)) continue
    if (!itemPlainText(item).trim()) continue
    eligibleIds.push(item.id)
  }
  if (!eligibleIds.length) return

  const { rects, viewportHeight } = measureWindowElements(
    timeline.value,
    '[data-inbox-message]',
    'data-inbox-message',
    new Set(eligibleIds),
  )
  const batches = rects.length && viewportHeight
    ? selectWindowedBatches(rects, viewportHeight, { batchSize: 8, maxBatches: 3 })
    : selectFallbackWindowBatches(eligibleIds, { anchorId: highlightItemId.value, batchSize: 8, maxBatches: 3 })

  for (const batch of batches) {
    if (selected.value !== convId || workingLocale.value !== targetLocale) break
    const runnable = batch.filter((id) => {
      if (translatingItemIds.has(id)) return false
      const current = detail.value?.items.find(i => i.id === id)
      return Boolean(current && current.translation?.locale !== targetLocale)
    })
    if (!runnable.length) continue
    for (const id of runnable) translatingItemIds.add(id)
    try {
      const { byId, customerLocaleUpdate } = await translateConversationItemsBatch(convId, runnable, targetLocale)
      if (selected.value !== convId || workingLocale.value !== targetLocale) break
      for (const itemId of runnable) {
        const hit = byId.get(itemId)
        if (!hit) {
          failedAutoTranslateKeys.add(`${convId}:${itemId}:${targetLocale}`)
          continue
        }
        if (detail.value && detail.value.conversation.id === convId) {
          const target = detail.value.items.find(i => i.id === itemId)
          if (target) target.translation = hit
          if (customerLocaleUpdate) detail.value.conversation.customerLocale = customerLocaleUpdate
        }
        const listRow = rows.value.find(r => r.id === convId)
        if (listRow && listRow.latestItemId === itemId) {
          const preview = partsToPreview(hit.translatedParts)
          if (preview) {
            listRow.translatedPreview = preview
            listRow.translatedPreviewLocale = targetLocale
          }
        }
      }
    } catch {
      for (const itemId of runnable) failedAutoTranslateKeys.add(`${convId}:${itemId}:${targetLocale}`)
    } finally {
      for (const itemId of runnable) translatingItemIds.delete(itemId)
    }
  }
}

async function autoTranslateListPreviews() {
  if (!preferencesLoaded.value || !memberPref.autoTranslateIncoming) return
  const targetLocale = workingLocale.value
  const eligibleRows: InboxConversation[] = []
  for (const row of rows.value) {
    if (row.translatedPreview || !row.latestItemId || !row.previewText?.trim()) continue
    const key = `${row.id}:${row.latestItemId}:${targetLocale}`
    if (translatingPreviewKeys.has(key) || failedPreviewKeys.has(key)) continue
    eligibleRows.push(row)
  }
  if (!eligibleRows.length) return

  const eligibleIds = new Set(eligibleRows.map(r => r.id))
  const { rects, viewportHeight } = measureWindowElements(
    listContainer.value,
    '[data-inbox-conversation-id]',
    'data-inbox-conversation-id',
    eligibleIds,
  )
  const batches = rects.length && viewportHeight
    ? selectWindowedBatches(rects, viewportHeight, { batchSize: 8, maxBatches: 3 })
    : selectFallbackWindowBatches(eligibleRows.map(r => r.id), { batchSize: 8, maxBatches: 3, preferHead: true })

  for (const batch of batches) {
    if (workingLocale.value !== targetLocale) break
    const pending = batch
      .map(convId => eligibleRows.find(r => r.id === convId))
      .filter((r): r is InboxConversation => Boolean(r && r.latestItemId))
      .map(r => ({ convId: r.id, itemId: r.latestItemId!, key: `${r.id}:${r.latestItemId}:${targetLocale}` }))
      .filter(p => !translatingPreviewKeys.has(p.key))
    if (!pending.length) continue

    for (const p of pending) translatingPreviewKeys.add(p.key)
    try {
      const res = await useApiFetch<{ items: InboxConversation[] }>('/api/admin/inbox/conversations', {
        query: {
          locale: targetLocale,
          translate: '1',
          ids: pending.map(p => p.convId).join(','),
        },
      })
      if (workingLocale.value !== targetLocale) break
      const returnedById = new Map((res.items ?? []).map(r => [r.id, r]))
      for (const p of pending) {
        const updated = returnedById.get(p.convId)
        if (!updated?.translatedPreview) {
          failedPreviewKeys.add(p.key)
          continue
        }
        const targetRow = rows.value.find(r => r.id === p.convId)
        if (!targetRow || targetRow.latestItemId !== p.itemId) continue
        targetRow.translatedPreview = updated.translatedPreview
        targetRow.translatedPreviewLocale = updated.translatedPreviewLocale ?? targetLocale
        if (updated.customerLocale) {
          targetRow.customerLocale = updated.customerLocale
        }
      }
    } catch {
      for (const p of pending) failedPreviewKeys.add(p.key)
    } finally {
      for (const p of pending) translatingPreviewKeys.delete(p.key)
    }
  }
}

const canReassign = computed(() => {
  const role = org.value.role ?? ''
  return role
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === 'owner' || part === 'manager')
})

const members = ref<InboxMember[]>([])
async function loadMembers() {
  if (!canAccessInbox.value) return
  try {
    const data = await useApiFetch<{ items: InboxMember[] }>('/api/admin/inbox/members')
    members.value = data.items
  } catch {
    /* Keep existing cached member list. */
  }
}

const searchOpen = ref(false)
const listContainer = ref<HTMLElement | null>(null)
const timeline = ref<HTMLElement | null>(null)
const composerRef = ref<InstanceType<typeof InboxComposer> | null>(null)
const rowMenus = new Map<string, InstanceType<typeof InboxRowMenu>>()
function setRowMenuRef(id: string, el: unknown) {
  if (el) rowMenus.set(id, el as InstanceType<typeof InboxRowMenu>)
  else rowMenus.delete(id)
}

const snoozeChoices = ['hour', 'threeHours', 'tomorrow', 'monday', 'week', 'month'] as const
const sortOptions: InboxSort[] = ['activity_desc', 'waiting_asc', 'started_desc', 'priority_desc']

// Queue, status, assignee, and sort state
const initialHasConversation = typeof route.query.conversationId === 'string' && !!route.query.conversationId
const initialQueryStatus = inboxStatusFilter(route.query.status)
const queue = ref<InboxQueue>(initialHasConversation || initialQueryStatus ? 'all' : 'mine')
const isMentions = computed(() => queue.value === 'mentions')

const filters = reactive<{
  q: string
  status: InboxStatusFilter
  channel: 'all' | 'widget' | 'slack'
  assignee: 'anyone' | 'unassigned' | string
  priority: 'all' | 'normal' | 'high'
}>({
  q: '',
  status: initialHasConversation ? 'all' : (initialQueryStatus ?? 'open'),
  channel: 'all',
  assignee: 'anyone',
  priority: 'all',
})

const sortChoice = reactive<Partial<Record<InboxQueue, InboxSort>>>({})
const activeSort = computed<InboxSort>({
  get: () => sortChoice[queue.value] ?? (queue.value === 'unassigned' ? 'waiting_asc' : 'activity_desc'),
  set: (value) => {
    sortChoice[queue.value] = value
  },
})

const mentionFilter = ref<'all' | 'unread'>('all')

const queueStatusOptions = computed<InboxStatusFilter[]>(() => {
  if (queue.value === 'mine') return ['all', 'open', 'pending', 'snoozed']
  if (queue.value === 'unassigned') return ['open', 'pending']
  return [...INBOX_STATUS_FILTERS]
})

const statusLabel = (value: InboxStatusFilter) =>
  value === 'all' ? (queue.value === 'mine' ? t('inbox.allActive') : t('inbox.all')) : t(`inbox.statuses.${value}`)

const assigneeFilterLabel = computed(() => {
  if (filters.assignee === 'anyone') return t('inbox.anyAssignee')
  if (filters.assignee === 'unassigned') return t('inbox.unassigned')
  if (filters.assignee === currentUserId.value) return t('inbox.you')
  return members.value.find((m) => m.id === filters.assignee)?.name || t('inbox.anyAssignee')
})

const hasFilters = computed(
  () => !!filters.q.trim() || filters.channel !== 'all' || filters.priority !== 'all' || (queue.value === 'all' && (filters.status !== 'all' || filters.assignee !== 'anyone')),
)

const linkFeedbackOpen = ref(false)
const linkFeedbackMessage = ref<InboxMessage | null>(null)
function openLinkFeedbackModal(item: InboxMessage) {
  linkFeedbackMessage.value = item
  linkFeedbackOpen.value = true
}
const channelFilterLabel = computed(() =>
  filters.channel === 'slack'
    ? t('integrations.inbox.channelSlack')
    : filters.channel === 'widget'
      ? t('integrations.inbox.channelWidget')
      : t('integrations.inbox.channelAll'),
)

const rows = ref<(InboxConversation & { customer: InboxCustomer })[]>([])
const nextCursor = ref<string | null>(null)
const mentionRows = ref<InboxMentionItem[]>([])
const mentionNextCursor = ref<string | null>(null)

// Multi-select bulk actions (Intercom A+B pattern)
const checkedIds = reactive(new Set<string>())
const selectedRows = computed(() => rows.value.filter((row) => checkedIds.has(row.id)))
const selecting = computed(() => !isMentions.value && selectedRows.value.length > 0)
const allChecked = computed(() => rows.value.length > 0 && rows.value.every((row) => checkedIds.has(row.id)))
const bulkBusy = ref(false)

function toggleCheck(id: string) {
  if (checkedIds.has(id)) checkedIds.delete(id)
  else checkedIds.add(id)
}
function toggleCheckAll() {
  if (allChecked.value) checkedIds.clear()
  else rows.value.forEach((row) => checkedIds.add(row.id))
}

const selected = ref<string | null>(null)
const detail = ref<InboxDetail | null>(null)
const highlightItemId = ref<string | null>(null)
let highlightTimer: ReturnType<typeof setTimeout> | undefined
function flashMentionItem(itemId: string | null) {
  clearTimeout(highlightTimer)
  highlightItemId.value = itemId
  if (itemId) {
    highlightTimer = setTimeout(() => {
      if (highlightItemId.value === itemId) highlightItemId.value = null
    }, 2200)
  }
}

const drafts = reactive({
  reply: {} as Record<string, string>,
  note: {} as Record<string, string>,
})
const composerModes = reactive<Record<string, 'reply' | 'note'>>({})
const draftImages = reactive<Record<string, { key: string }[]>>({})
const uploadCounts = reactive<Record<string, number>>({})
const deliveryModes = reactive<Record<string, 'auto' | 'immediate'>>({})
const emailResults = reactive<Record<string, EmailResult>>({})
const emailSending = reactive<Record<string, boolean>>({})

const images = computed(() => (selected.value ? draftImages[selected.value] || [] : []))
const uploading = computed(() => !!selected.value && !!uploadCounts[selected.value])
const replyDraft = computed({
  get: () => (selected.value ? drafts.reply[selected.value] || '' : ''),
  set: (value: string) => {
    if (selected.value) drafts.reply[selected.value] = value
  },
})
const noteDraft = computed({
  get: () => (selected.value ? drafts.note[selected.value] || '' : ''),
  set: (value: string) => {
    if (selected.value) drafts.note[selected.value] = value
  },
})
const deliveryMode = computed({
  get: () => (selected.value ? deliveryModes[selected.value] ?? 'auto' : 'auto'),
  set: (value: 'auto' | 'immediate') => {
    if (selected.value) deliveryModes[selected.value] = value
  },
})
const activeComposerMode = computed<'reply' | 'note'>({
  get: () => {
    const id = selected.value
    const conv = detail.value?.conversation
    if (!id || !conv) return 'reply'
    const assignedToOther =
      ['open', 'pending'].includes(conv.status) && !!conv.assignee && conv.assignee.id !== currentUserId.value
    if (conv.status === 'snoozed' || (assignedToOther && !canReassign.value)) return 'note'
    return composerModes[id] ?? (assignedToOther ? 'note' : 'reply')
  },
  set: (value) => {
    if (selected.value) composerModes[selected.value] = value
  },
})

const error = ref('')
const loading = ref(true)
const sending = ref(false)
const noteSending = ref(false)
const activeAction = ref<string | null>(null)
const busy = computed(() => sending.value || noteSending.value || activeAction.value !== null)
let commandQueue: Promise<void> = Promise.resolve()

const showDetails = ref(true)
const drawer = ref(false)
const wide = ref(false)
const feedbacks = ref<{ id: string; slug: string; title: string; status: string }[]>([])
const feedbackPage = ref(0)
const feedbackTotal = ref(0)
const feedbackSlug = ref<string | null>(null)
const feedbackOpen = ref(false)
const pending = new Map<string, { signature: string; requestId: string; expectedLastSeq: number }>()

let listVersion = 0
let detailVersion = 0
let polling: ReturnType<typeof setInterval> | undefined
let media: MediaQueryList | undefined
let pollingBusy = false

const date = (value: string | null) => (value ? new Date(value).toLocaleString(locale.value) : '')

function waitLabel(iso: string | null) {
  if (!iso) return ''
  const minutes = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function canManageConversation(conv: InboxConversation | undefined) {
  if (!conv || conv.status === 'closed') return false
  return canReassign.value || !conv.assignee || conv.assignee.id === currentUserId.value
}

const detailManageable = computed(() => canManageConversation(detail.value?.conversation))
const detailCanSnooze = computed(
  () => detailManageable.value && ['open', 'pending'].includes(detail.value?.conversation.status ?? ''),
)
const detailCanClose = computed(
  () => detailManageable.value && detail.value?.conversation.status !== 'closed',
)
const detailCanQuickClaim = computed(
  () =>
    !!detail.value &&
    !detail.value.conversation.assignee &&
    ['open', 'pending'].includes(detail.value.conversation.status),
)

const statusHint = computed(() => {
  const conversation = detail.value?.conversation
  if (!conversation) return ''
  const label = t(`inbox.statuses.${conversation.status}`)
  return conversation.stateDueAt
    ? `${label} · ${t(conversation.status === 'snoozed' ? 'inbox.wakeAt' : 'inbox.closeAt')} ${date(conversation.stateDueAt)}`
    : label
})

// Onboarding integration
const takeoverPulse = ref(false)
function pointToTakeover() {
  composerRef.value?.focusTakeoverButton()
  takeoverPulse.value = false
  requestAnimationFrame(() => {
    takeoverPulse.value = true
  })
}
const { state: onboarding } = useOnboarding()
watch([() => detail.value?.conversation, () => onboarding.value.highlightReply], async ([conversation]) => {
  if (!conversation || conversation.id !== onboarding.value.highlightReply) return
  onboarding.value.highlightReply = null
  await nextTick()
  if (conversation.status === 'ai_handling') pointToTakeover()
  else if (['open', 'pending'].includes(conversation.status)) composerRef.value?.focusReply()
})

const takeoverFocusId = ref<string | null>(null)
const canReply = computed(
  () =>
    !!detail.value &&
    ['open', 'pending'].includes(detail.value.conversation.status) &&
    (!detail.value.conversation.assignee || detail.value.conversation.assignee.id === currentUserId.value),
)
watch(canReply, async (available) => {
  if (!available || takeoverFocusId.value !== selected.value) return
  takeoverFocusId.value = null
  await nextTick()
  composerRef.value?.focusReply()
})

function openFeedback(slug: string) {
  feedbackSlug.value = slug
  feedbackOpen.value = true
}
function openArticle(slug: string) {
  window.open(localePath(`/help/${encodeURIComponent(slug)}`), '_blank', 'noopener,noreferrer')
}

function showSystemNotice(part: Content['parts'][number]) {
  if (part.type === 'contact_collect') return true
  return (
    part.type === 'system_event' &&
    ((part.kind === 'handoff' && part.reason !== 'ai_error') ||
      ['takeover', 'snoozed', 'resumed', 'closed', 'assigned', 'unassigned'].includes(part.kind))
  )
}

function handoffNotice(part: SystemEventPart) {
  if (part.reason === 'ai_paused' && part.detail && te(`inbox.handoffNotices.${part.detail}`))
    return t(`inbox.handoffNotices.${part.detail}`)
  const builtin = part.rule?.id
  const key =
    part.reason === 'support_rule' &&
    builtin &&
    ['builtin-billing', 'builtin-account-access', 'builtin-privacy-legal'].includes(builtin)
      ? builtin
      : part.reason
  return t(`inbox.handoffNotices.${key}`)
}

function customerHandoff(content: Content) {
  return content.parts.find((part): part is SystemEventPart =>
    part.type === 'system_event' && part.kind === 'handoff' && !isSystemHandoffReason(part.reason),
  )
}

function customerConfirmation(content: Content) {
  const part = customerHandoff(content)
  return part ? t(`widget.conversationNotices.${customerNoticeKind(part.reason, part.rule?.id)}`) : ''
}

function systemNoticeText(
  part: SystemEventPart,
  author: { id: string; name: string | null } | null,
) {
  const actorName = author?.name || t('widget.messageStaff')
  if (part.kind === 'takeover') {
    return t(author?.id && author.id === currentUserId.value ? 'inbox.noticeTakeoverSelf' : 'inbox.noticeTakeover', {
      name: actorName,
    })
  }
  if (part.kind === 'snoozed') {
    return t('inbox.noticeSnoozed', { name: actorName, time: date(part.dueAt ?? null) })
  }
  if (part.kind === 'resumed') {
    return part.reason === 'timeout' ? t('inbox.noticeResumedTimeout') : t('inbox.noticeResumed', { name: actorName })
  }
  if (part.kind === 'closed') {
    return t('inbox.noticeClosed', { name: actorName })
  }
  if (part.kind === 'assigned') {
    const targetName = part.toAssigneeName || t('widget.messageStaff')
    if (part.reason === 'auto_reply') return t('inbox.noticeAssignedAutoReply', { actor: targetName })
    if (part.reason === 'auto_snooze') return t('inbox.noticeAssignedAutoSnooze', { actor: targetName })
    if (part.reason === 'admin_takeover') {
      return t('inbox.noticeAssignedAdminTakeover', {
        actor: actorName,
        previous: part.fromAssigneeName || t('widget.messageStaff'),
      })
    }
    if (author?.id && part.toAssigneeId === author.id) {
      return t('inbox.noticeAssignedSelf', { actor: actorName })
    }
    return t('inbox.noticeAssignedManual', { actor: actorName, target: targetName })
  }
  if (part.kind === 'unassigned') {
    const previousName = part.fromAssigneeName || t('widget.messageStaff')
    if (part.reason === 'member_suspended') return t('inbox.noticeUnassignedMemberSuspended', { previous: previousName })
    if (part.reason === 'member_removed') return t('inbox.noticeUnassignedMemberRemoved', { previous: previousName })
    if (author?.id && part.fromAssigneeId === author.id) {
      return t('inbox.noticeUnassignedSelf', { actor: actorName })
    }
    return t('inbox.noticeUnassignedManual', { actor: actorName, previous: previousName })
  }
  return ''
}

const visibleItems = computed(() =>
  (detail.value?.items ?? []).filter(
    (item) => item.authorType !== 'system' || item.content.parts.some(showSystemNotice),
  ),
)

const hasThreadTranslations = computed(() => visibleItems.value.some(itemHasWorkingVersion))
const threadShowsTranslations = computed(() => visibleItems.value.some(itemShowsTranslation))
const effectiveCustomerLocale = computed(() =>
  detail.value
    ? deriveConversationCustomerLocale(detail.value.items, detail.value.conversation.customerLocale)
    : null,
)
const detailConversationWithLocale = computed(() =>
  detail.value
    ? { ...detail.value.conversation, customerLocale: effectiveCustomerLocale.value }
    : null,
)

const threadTitle = computed(() => {
  const conv = detail.value?.conversation
  if (!conv) return t('inbox.title')
  const firstCustomer = detail.value?.items.find((item) => item.authorType === 'customer')
  if (firstCustomer && itemShowsTranslation(firstCustomer) && firstCustomer.translation) {
    const line = firstCustomer.translation.translatedParts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map(p => p.text)
      .join(' ')
      .split(/\r?\n/)[0]
      ?.replace(/\s+/g, ' ')
      .trim()
    if (line) return applyLocalizedSamplePrefix(conv.title, line, workingLocale.value, 120)
  }
  return conv.title || t('inbox.title')
})

function noteTextOf(content: Content) {
  const part = content.parts.find((p) => p.type === 'text')
  return part && part.type === 'text' ? part.text : ''
}

function noteMentionsOf(content: Content) {
  const part = content.parts.find((p) => p.type === 'text')
  return part && part.type === 'text' && 'mentions' in part && Array.isArray(part.mentions)
    ? (part.mentions as { userId: string; name: string }[])
    : []
}

function noteSegments(content: Content) {
  const text = noteTextOf(content)
  const mentions = noteMentionsOf(content)
  if (!mentions.length) return [{ text, mention: null as { userId: string; name: string } | null }]
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(${mentions.map((m) => `@${escape(m.name)}`).join('|')})`)
  return text
    .split(pattern)
    .filter(Boolean)
    .map((part) => ({
      text: part,
      mention: mentions.find((m) => `@${m.name}` === part) ?? null,
    }))
}

async function refreshList(more = false) {
  const version = ++listVersion
  loading.value = true
  error.value = ''
  try {
    if (isMentions.value) {
      const cursor = more ? mentionNextCursor.value : null
      const data = await useApiFetch<{ items: InboxMentionItem[]; nextCursor: string | null }>(
        '/api/admin/inbox/mentions',
        { query: { filter: mentionFilter.value, ...(cursor ? { cursor } : {}) } },
      )
      if (version !== listVersion) return
      mentionRows.value = more
        ? [...new Map([...mentionRows.value, ...data.items].map((row) => [row.conversation.id, row])).values()]
        : data.items
      mentionNextCursor.value = data.nextCursor
    } else {
      const cursor = more ? nextCursor.value : null
      const data = await useApiFetch<{ items: typeof rows.value; nextCursor: string | null }>(
        '/api/admin/inbox/conversations',
        {
          query: {
            queue: queue.value,
            status: filters.status,
            channel: filters.channel,
            ...(queue.value === 'all' ? { assignee: filters.assignee } : {}),
            priority: filters.priority,
            q: filters.q,
            sort: activeSort.value,
            locale: workingLocale.value,
            ...(cursor ? { cursor } : {}),
          },
        },
      )
      if (version !== listVersion) return
      rows.value = more
        ? [...new Map([...rows.value, ...data.items].map((row) => [row.id, row])).values()]
        : data.items
      nextCursor.value = data.nextCursor
      await nextTick()
      void autoTranslateListPreviews()
    }
    void refreshBadge()
  } catch {
    if (version === listVersion) error.value = t('inbox.loadFailed')
  } finally {
    if (version === listVersion) loading.value = false
  }
}

async function loadDetail(id: string, older = false, initial = false) {
  const version = detailVersion
  const requestedLocale = workingLocale.value
  const query = older
    ? { beforeSeq: detail.value?.nextBeforeSeq, locale: workingLocale.value }
    : initial
      ? { locale: workingLocale.value }
      : { afterSeq: detail.value?.nextAfterSeq ?? 0, locale: workingLocale.value }
  const data = await useApiFetch<InboxDetail>(`/api/admin/inbox/conversations/${id}`, { query })
  if (id !== selected.value || version !== detailVersion || requestedLocale !== workingLocale.value) return
  Object.assign(emailResults, data.emails)
  const atBottom =
    !timeline.value || timeline.value.scrollHeight - timeline.value.scrollTop - timeline.value.clientHeight < 80
  const previousHeight = timeline.value?.scrollHeight ?? 0
  if (detail.value && !initial) {
    const items = [...new Map([...detail.value.items, ...data.items].map((item) => [item.id, item])).values()].sort(
      (a, b) => a.seq - b.seq,
    )
    if (data.conversation.lastSeq < detail.value.conversation.lastSeq) return
    detail.value = {
      ...data,
      conversation: {
        ...data.conversation,
        customerLocale: data.conversation.customerLocale ?? detail.value.conversation.customerLocale ?? null,
      },
      items,
      nextBeforeSeq: older ? data.nextBeforeSeq : detail.value.nextBeforeSeq,
      nextAfterSeq: older ? data.nextAfterSeq : data.nextAfterSeq,
    }
  } else detail.value = data
  markMentionReadLocal(id)
  await nextTick()
  if (timeline.value) {
    if (highlightItemId.value && initial) {
      const target = timeline.value.querySelector(`[data-inbox-message="${highlightItemId.value}"]`)
      if (target) target.scrollIntoView({ block: 'center' })
      else timeline.value.scrollTop = timeline.value.scrollHeight
    } else if (older) {
      timeline.value.scrollTop += timeline.value.scrollHeight - previousHeight
    } else if (initial || atBottom) {
      timeline.value.scrollTop = timeline.value.scrollHeight
    }
  }
  void autoTranslateVisibleItems()
  if (!older) reportRead()
}

function reportRead() {
  const id = selected.value
  const element = timeline.value
  if (
    !id ||
    !detail.value ||
    !element ||
    document.hidden ||
    feedbackOpen.value ||
    !element.clientHeight ||
    element.scrollHeight - element.scrollTop - element.clientHeight > 8
  )
    return
  markRead(id, detail.value.nextAfterSeq)
}

async function loadFeedback(more = false) {
  const id = selected.value
  if (!id) return
  const page = more ? feedbackPage.value + 1 : 1
  const data = await useApiFetch<{ data: typeof feedbacks.value; pagination: { total: number } }>('/api/admin/posts', {
    query: { sourceConversationId: id, merged: 'all', page, pageSize: 20, sort: 'createdAt', order: 'desc' },
  })
  if (id !== selected.value) return
  feedbacks.value = more ? [...feedbacks.value, ...data.data] : data.data
  feedbackPage.value = page
  feedbackTotal.value = data.pagination.total
}

function clearSelection() {
  takeoverFocusId.value = null
  selected.value = null
  detail.value = null
  highlightItemId.value = null
  showAllOriginals.value = false
  toggledOriginalIds.clear()
  detailVersion++
}

function select(id: string, mentionItemId?: string) {
  flashMentionItem(mentionItemId ?? null)
  void open(id)
  if (route.query.conversationId !== id) void router.replace({ query: { ...route.query, conversationId: id } })
}

async function open(id: string) {
  if (id !== selected.value) {
    takeoverFocusId.value = null
    showAllOriginals.value = false
    toggledOriginalIds.clear()
  }
  detailVersion++
  selected.value = id
  detail.value = null
  feedbacks.value = []
  feedbackTotal.value = 0
  showDetails.value = true
  error.value = ''
  try {
    await Promise.all([loadDetail(id, false, true), loadFeedback()])
    if (isMentions.value) {
      const mRow = mentionRows.value.find((m) => m.conversation.id === id)
      if (mRow && !mRow.readAt) mRow.readAt = new Date().toISOString()
    }
    const listRow = rows.value.find((r) => r.id === id)
    if (listRow) listRow.hasUnreadMention = false
    void refreshBadge()
  } catch {
    if (id === selected.value) error.value = t('inbox.loadFailed')
  }
}

function selectQueue(nextQueue: InboxQueue) {
  if (queue.value === nextQueue) return
  queue.value = nextQueue
  checkedIds.clear()
  if (nextQueue !== 'mentions' && !queueStatusOptions.value.includes(filters.status)) {
    filters.status = 'open'
  }
  void refreshList()
}

function pickStatus(status: InboxStatusFilter) {
  filters.status = status
  if (route.query.status !== undefined) {
    const { status: _status, ...query } = route.query
    void router.replace({ query })
  }
}

function shouldAdvanceAfterAction(action: string, extra: Record<string, unknown>) {
  if (action === 'close' || action === 'snooze') return true
  if (action === 'assign') {
    const target = extra.assigneeUserId as string | null
    if (queue.value === 'mine' && target !== currentUserId.value) return true
    if (queue.value === 'unassigned' && target !== null && target !== currentUserId.value) return true
    if (queue.value === 'all' && filters.assignee !== 'anyone') {
      if (filters.assignee === 'unassigned' && target !== null) return true
      if (filters.assignee !== 'unassigned' && target !== filters.assignee) return true
    }
  }
  return false
}

function advanceIfRemoved(actedId: string, previousIds: string[]) {
  if (selected.value !== actedId) return
  const stillVisible = rows.value.some((r) => r.id === actedId)
  if (stillVisible) return
  const oldIndex = previousIds.indexOf(actedId)
  const nextRow = rows.value[Math.min(oldIndex, rows.value.length - 1)] ?? rows.value[0] ?? null
  if (nextRow && window.matchMedia('(min-width: 768px)').matches) {
    select(nextRow.id)
  } else {
    clearSelection()
  }
}

function handleApiError(e: unknown, conversationId: string) {
  type InboxErrorPayload = { code?: string; assignee?: { name?: string | null } }
  const err = e as {
    statusCode?: number
    status?: number
    data?: InboxErrorPayload & { data?: InboxErrorPayload }
  }
  const status = err?.statusCode ?? err?.status
  const payload = err?.data?.data ?? err?.data
  const code = payload?.code
  if (status === 409) pending.delete(conversationId)
  if (code === 'assignee_conflict') {
    const name = payload?.assignee?.name
    toast.warning(name ? t('inbox.assigneeConflictNamed', { name }) : t('inbox.assigneeConflict'))
  } else if (code === 'no_change') {
    // State already matches the requested outcome; caller refreshes silently.
  } else if (code === 'forbidden' || status === 403) {
    toast.warning(t('inbox.actionForbidden'))
  } else if (status === 409) {
    toast.error(t('inbox.conflict'))
  } else {
    toast.error(t('inbox.operationFailed'))
  }
}

async function command(action: string, extra: Record<string, unknown> = {}) {
  if (action === 'reply' ? sending.value : activeAction.value !== null) return
  const id = selected.value
  const version = detailVersion
  if (action === 'reply') sending.value = true
  else activeAction.value = action
  const previous = commandQueue
  let release!: () => void
  commandQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await previous
    if (id === selected.value && version === detailVersion) await executeCommand(action, extra)
  } finally {
    if (action === 'reply') sending.value = false
    else activeAction.value = null
    release()
  }
}

async function executeCommand(action: string, extra: Record<string, unknown> = {}) {
  if (!detail.value || !selected.value) return
  const id = selected.value
  const version = detailVersion
  const prevRowIds = rows.value.map((r) => r.id)
  const sendable = !!replyDraft.value.trim() || images.value.length > 0
  if (action === 'reply' && (!canReply.value || !sendable || uploading.value)) return

  const finalReplyText = replyDraft.value.trim()
  const translationCache = extra.translationCache as { locale: string; sourceLocale?: string; text: string } | undefined

  const content: Content = {
    parts: [
      ...(finalReplyText ? [{ type: 'text' as const, text: finalReplyText }] : []),
      ...images.value.map((image) => ({ type: 'image' as const, storage_key: image.key })),
    ],
  }
  const payload =
    action === 'reply'
      ? {
          notifyByEmail: deliveryMode.value === 'immediate',
          content,
          ...(translationCache && finalReplyText ? { translationCache } : {}),
        }
      : { action, ...extra }
  const signature = JSON.stringify([action, payload])
  let request = pending.get(id)
  if (!request || request.signature !== signature) {
    request = { signature, requestId: crypto.randomUUID(), expectedLastSeq: detail.value.conversation.lastSeq }
    pending.set(id, request)
  }
  error.value = ''
  try {
    const body =
      action === 'reply' || action === 'assign' || action === 'takeover_assignee'
        ? { ...payload, requestId: request.requestId }
        : { ...payload, requestId: request.requestId, expectedLastSeq: request.expectedLastSeq }
    const result = await useApiFetch<InboxCommandResult>(
      `/api/admin/inbox/conversations/${id}/${action === 'reply' ? 'replies' : 'actions'}`,
      { method: 'POST', retry: 0, body },
    )
    if (action === 'reply' && result.slackDelivery?.status === 'failed') {
      toast.error(t('integrations.inbox.slackSyncFailed', { error: result.slackDelivery.error || 'unknown' }))
    }
    pending.delete(id)
    const row = rows.value.find((r) => r.id === id)
    if (row) {
      Object.assign(row, {
        ...result.conversation,
        customerLocale: result.conversation.customerLocale ?? row.customerLocale ?? null,
      })
    }
    if (id === selected.value && detail.value) {
      detail.value.conversation = {
        ...result.conversation,
        customerLocale: result.conversation.customerLocale ?? detail.value.conversation.customerLocale ?? null,
      }
    }

    if (action === 'takeover' && id === selected.value && version === detailVersion) {
      if (result.conversation.takeoverPending) takeoverFocusId.value = id
      else {
        composerModes[id] = 'reply'
        composerRef.value?.focusReply()
      }
    }
    if (action === 'takeover_assignee' && id === selected.value) {
      composerModes[id] = 'reply'
      composerRef.value?.focusReply()
    }
    if (action === 'reply') {
      drafts.reply[id] = ''
      draftImages[id] = []
      if (result.email) emailResults[result.item.id] = result.email
    }

    await refreshList()
    if (shouldAdvanceAfterAction(action, extra)) {
      advanceIfRemoved(id, prevRowIds)
    } else if (id === selected.value) {
      void loadDetail(id).catch(() => {
        if (id === selected.value && version === detailVersion) error.value = t('inbox.loadFailed')
      })
    }
  } catch (e) {
    handleApiError(e, id)
    if (id === selected.value) await loadDetail(id).catch(() => {})
    void refreshList()
  }
}

async function sendInternalNote(mentionUserIds: string[]) {
  const id = selected.value
  const text = noteDraft.value.trim()
  if (!id || !text || noteSending.value) return
  noteSending.value = true
  try {
    const result = await useApiFetch<InboxNoteResult>(`/api/admin/inbox/conversations/${id}/notes`, {
      method: 'POST',
      retry: 0,
      body: { requestId: crypto.randomUUID(), text, mentionUserIds },
    })
    drafts.note[id] = ''
    if (id === selected.value && detail.value) {
      detail.value.conversation = result.conversation
      if (!detail.value.items.some((item) => item.id === result.item.id)) {
        detail.value.items.push(result.item)
        detail.value.items.sort((a, b) => a.seq - b.seq)
      }
      detail.value.nextAfterSeq = Math.max(detail.value.nextAfterSeq, result.item.seq)
      await nextTick()
      if (timeline.value) timeline.value.scrollTop = timeline.value.scrollHeight
    }
    void refreshList()
  } catch (e) {
    handleApiError(e, id)
  } finally {
    noteSending.value = false
  }
}

async function executeRowAction(
  row: InboxConversation,
  action: string,
  extra: Record<string, unknown> = {},
) {
  const prevRowIds = rows.value.map((r) => r.id)
  try {
    const body =
      action === 'assign' || action === 'takeover_assignee'
        ? { action, ...extra, requestId: crypto.randomUUID() }
        : { action, ...extra, requestId: crypto.randomUUID(), expectedLastSeq: row.lastSeq }
    const result = await useApiFetch<InboxCommandResult>(
      `/api/admin/inbox/conversations/${row.id}/actions`,
      { method: 'POST', retry: 0, body },
    )
    if (selected.value === row.id && detail.value) {
      detail.value.conversation = result.conversation
    }
    await refreshList()
    if (selected.value === row.id) {
      if (shouldAdvanceAfterAction(action, extra)) advanceIfRemoved(row.id, prevRowIds)
      else void loadDetail(row.id).catch(() => {})
    }
  } catch (e) {
    handleApiError(e, row.id)
    void refreshList()
    if (selected.value === row.id) void loadDetail(row.id).catch(() => {})
  }
}

async function startMentionOnConversation(conversationId: string, memberId: string | null) {
  if (selected.value !== conversationId) {
    select(conversationId)
    await nextTick()
  }
  composerModes[conversationId] = 'note'
  await nextTick()
  composerRef.value?.insertAt(memberId)
}

async function handOffConversation(conv: InboxConversation) {
  try {
    await useApiFetch<InboxCommandResult>(`/api/admin/inbox/conversations/${conv.id}/actions`, {
      method: 'POST',
      retry: 0,
      body: { action: 'assign', assigneeUserId: null, requestId: crypto.randomUUID() },
    })
    if (queue.value === 'mine') queue.value = 'unassigned'
    await refreshList()
    select(conv.id)
    await nextTick()
    composerModes[conv.id] = 'note'
    await nextTick()
    composerRef.value?.insertAt(null)
  } catch (e) {
    handleApiError(e, conv.id)
  }
}

async function runBulkAction(
  action: 'assign' | 'snooze' | 'close',
  extra: Record<string, unknown> = {},
) {
  if (bulkBusy.value || !selectedRows.value.length) return
  if (action === 'close') {
    const confirmed = await confirm({
      title: t('inbox.close'),
      description: t('inbox.confirmBulkClose', { count: selectedRows.value.length }),
      confirmText: t('inbox.close'),
      cancelText: t('inbox.cancel'),
    })
    if (!confirmed || !selectedRows.value.length) return
  }
  bulkBusy.value = true
  const ids = selectedRows.value.map((r) => r.id)
  const prevRowIds = rows.value.map((r) => r.id)
  try {
    const result = await useApiFetch<InboxBatchResult>('/api/admin/inbox/conversations/batch', {
      method: 'POST',
      retry: 0,
      body: { requestId: crypto.randomUUID(), conversationIds: ids, action, ...extra },
    })
    checkedIds.clear()
    if (result.updatedCount > 0) {
      const skippedDesc = result.skippedCount ? t('inbox.bulkSkipped', { count: result.skippedCount }) : undefined
      if (action === 'assign') {
        const target = extra.assigneeUserId as string | null
        const targetName =
          target === currentUserId.value
            ? t('inbox.you')
            : members.value.find((m) => m.id === target)?.name || t('widget.messageStaff')
        toast(
          target === null
            ? t('inbox.bulkUnassigned', { count: result.updatedCount })
            : t('inbox.bulkAssigned', { name: targetName, count: result.updatedCount }),
          skippedDesc ? { description: skippedDesc } : undefined,
        )
      } else if (action === 'snooze') {
        toast(t('inbox.bulkSnoozed', { count: result.updatedCount }), skippedDesc ? { description: skippedDesc } : undefined)
      } else {
        toast(t('inbox.bulkClosed', { count: result.updatedCount }), skippedDesc ? { description: skippedDesc } : undefined)
      }
    } else {
      toast(t('inbox.bulkNoChange'), { description: t('inbox.bulkNoChangeHint') })
    }
    await refreshList()
    if (selected.value && result.updatedIds.includes(selected.value)) {
      if (shouldAdvanceAfterAction(action, extra)) advanceIfRemoved(selected.value, prevRowIds)
      else void loadDetail(selected.value).catch(() => {})
    }
  } catch (e) {
    handleApiError(e, ids[0]!)
  } finally {
    bulkBusy.value = false
  }
}

async function retryEmail(itemId: string) {
  if (!selected.value || !emailResults[itemId]?.canRetry) return
  emailResults[itemId]!.canRetry = false
  emailSending[itemId] = true
  try {
    const result = await useApiFetch<{ email: EmailResult }>(
      `/api/admin/inbox/conversations/${selected.value}/items/${encodeURIComponent(itemId)}/email/retry`,
      { method: 'POST', body: {}, retry: 0 },
    )
    emailResults[itemId] = result.email
  } catch {
    emailResults[itemId] = { status: 'failed', canRetry: false }
  } finally {
    emailSending[itemId] = false
  }
}

function wakeTime(choice: string) {
  const value = new Date()
  if (choice === 'hour' || choice === 'threeHours')
    value.setHours(value.getHours() + (choice === 'hour' ? 1 : 3))
  else if (choice === 'tomorrow') {
    value.setDate(value.getDate() + 1)
    value.setHours(9, 0, 0, 0)
  } else if (choice === 'monday') {
    value.setDate(value.getDate() + ((8 - value.getDay()) % 7 || 7))
    value.setHours(9, 0, 0, 0)
  } else if (choice === 'week') value.setDate(value.getDate() + 7)
  else {
    const day = value.getDate()
    value.setDate(1)
    value.setMonth(value.getMonth() + 1)
    value.setDate(Math.min(day, new Date(value.getFullYear(), value.getMonth() + 1, 0).getDate()))
    value.setHours(9, 0, 0, 0)
  }
  return value.toISOString()
}

async function closeRowConversation(row: InboxConversation) {
  if (
    await confirm({
      title: t('inbox.close'),
      description: t('inbox.confirmClose'),
      confirmText: t('inbox.close'),
      cancelText: t('inbox.cancel'),
    })
  ) {
    await executeRowAction(row, 'close')
  }
}

async function closeConversation() {
  const id = selected.value
  if (
    await confirm({
      title: t('inbox.close'),
      description: t('inbox.confirmClose'),
      confirmText: t('inbox.close'),
      cancelText: t('inbox.cancel'),
    })
  ) {
    if (selected.value === id) await command('close')
  }
}

function resetFilters() {
  filters.q = ''
  filters.channel = 'all'
  filters.priority = 'all'
  if (queue.value === 'all') {
    filters.status = 'all'
    filters.assignee = 'anyone'
  } else {
    filters.status = 'open'
  }
  void refreshList()
}

function closeSearch() {
  searchOpen.value = false
  filters.q = ''
  void refreshList()
}

async function uploadFiles(files: File[]) {
  const id = selected.value
  if (!id || sending.value || !canReply.value || !files.length) return
  uploadCounts[id] = (uploadCounts[id] || 0) + 1
  for (const file of files) {
    if (!file.type.startsWith('image/') || file.size > 16 * 1024 * 1024) {
      toast.error(t('widget.uploadTooLarge', { size: 16 }))
      continue
    }
    if ((draftImages[id]?.length || 0) >= 9) {
      toast.error(t('widget.tooManyParts'))
      break
    }
    try {
      const body = new FormData()
      body.append('file', file)
      const result = await useApiFetch<{ key: string }>('/api/upload', { method: 'POST', body })
      ;(draftImages[id] ??= []).push({ key: result.key })
    } catch {
      toast.error(t('widget.uploadFailed'))
    }
  }
  uploadCounts[id]!--
}

watch(
  () => [filters.status, filters.channel, filters.assignee, filters.priority, activeSort.value, mentionFilter.value],
  () => {
    checkedIds.clear()
    void refreshList()
  },
)

watch(
  () => route.query.status,
  () => {
    const status = inboxStatusFilter(route.query.status)
    if (status) {
      queue.value = 'all'
      filters.status = status
    }
  },
)

watch(
  () => route.query.conversationId,
  (id) => {
    if (typeof id !== 'string') return
    if (id !== selected.value) {
      if (!rows.value.some((row) => row.id === id)) {
        queue.value = 'all'
        filters.status = 'all'
        filters.assignee = 'anyone'
        void refreshList()
      }
      void open(id)
    }
  },
)

const updateWidth = () => {
  wide.value = media?.matches ?? false
}
watch(feedbackOpen, () => {
  void nextTick(reportRead)
})

onMounted(() => {
  media = matchMedia('(min-width: 1360px)')
  updateWidth()
  media.addEventListener('change', updateWidth)
  document.addEventListener('visibilitychange', reportRead)
  if (!canAccessInbox.value) return
  void loadMembers()
  void refreshBadge()
  if (typeof route.query.conversationId === 'string') void open(route.query.conversationId)
  polling = setInterval(async () => {
    if (document.hidden || busy.value || pollingBusy || loading.value || !selected.value || !detail.value) return
    pollingBusy = true
    try {
      await loadDetail(selected.value)
    } catch {
      /* Preserve the current view. */
    } finally {
      pollingBusy = false
    }
  }, 5000)
})

onBeforeUnmount(() => {
  detailVersion++
  listVersion++
  clearInterval(polling)
  clearTimeout(highlightTimer)
  clearTimeout(timelineTranslateTimer)
  clearTimeout(listTranslateTimer)
  media?.removeEventListener('change', updateWidth)
  document.removeEventListener('visibilitychange', reportRead)
})

const { data: initialList, error: initialListError, status: initialListStatus } = await useFetch<{
  items: typeof rows.value
  nextCursor: string | null
}>('/api/admin/inbox/conversations', {
  query: {
    queue: queue.value,
    status: filters.status,
    channel: filters.channel,
    ...(queue.value === 'all' ? { assignee: filters.assignee } : {}),
    priority: filters.priority,
    q: filters.q,
    sort: activeSort.value,
    locale: workingLocale.value,
  },
  immediate: canAccessInbox.value && !isMentions.value,
  lazy: true,
})

watch(
  [initialList, initialListError, initialListStatus],
  ([data, failure, status]) => {
    if (listVersion !== 0) return
    if (data) {
      rows.value = data.items
      nextCursor.value = data.nextCursor
      void nextTick().then(() => autoTranslateListPreviews())
    }
    error.value = failure ? t('inbox.loadFailed') : ''
    loading.value = status === 'pending'
  },
  { immediate: true },
)
</script>

<template>
  <div v-if="!canAccessInbox" class="p-8">{{ t('inbox.forbidden') }}</div>
  <div v-else class="flex h-full min-h-0 flex-col bg-background" data-inbox>
    <div v-if="error" role="alert" class="border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">{{ error }}</div>
    <div class="flex min-h-0 flex-1 flex-col md:flex-row">
      <InboxQueueNav
        :queue="queue"
        :mine-open-count="mineOpenCount"
        :unassigned-open-count="unassignedOpenCount"
        :unread-mention-count="unreadMentionCount"
        @select="selectQueue"
      />

      <section
        class="flex w-full shrink-0 flex-col border-r border-border bg-card md:w-68 xl:w-80"
        :class="selected ? 'hidden md:flex' : ''"
        data-conversation-list
      >
        <div class="shrink-0 border-b border-border px-4 py-3">
          <div class="flex min-h-8 items-center justify-between gap-2">
            <h1 class="font-heading text-base font-bold">{{ t(`inbox.queues.${queue}`) }}</h1>
            <div class="flex items-center gap-0.5">
              <Button
                v-if="!isMentions"
                variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:bg-secondary/50 hover:text-foreground dark:hover:bg-secondary/50"
                :class="searchOpen ? 'bg-secondary text-foreground' : ''"
                :title="t('inbox.search')"
                :aria-label="t('inbox.search')"
                @click="searchOpen ? closeSearch() : (searchOpen = true)"
              >
                <Icon name="lucide:search" size="16" />
              </Button>
              <DropdownMenu v-if="!isMentions">
                <DropdownMenuTrigger as-child>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="relative size-8 text-muted-foreground hover:bg-secondary/50 hover:text-foreground dark:hover:bg-secondary/50"
                    :class="filters.channel !== 'all' ? 'bg-primary/10 text-primary' : ''"
                    :title="t('integrations.inbox.filterChannel')"
                    :aria-label="t('integrations.inbox.filterChannel')"
                    data-testid="inbox-channel-filter"
                  >
                    <Icon name="lucide:list-filter" size="16" />
                    <span v-if="filters.channel !== 'all'" class="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" class="w-44">
                  <DropdownMenuLabel class="text-xs">{{ t('integrations.inbox.filterChannel') }}</DropdownMenuLabel>
                  <FilterOptionItem :selected="filters.channel === 'all'" @select="filters.channel = 'all'">
                    {{ t('integrations.inbox.channelAll') }}
                  </FilterOptionItem>
                  <FilterOptionItem :selected="filters.channel === 'widget'" @select="filters.channel = 'widget'">
                    {{ t('integrations.inbox.channelWidget') }}
                  </FilterOptionItem>
                  <FilterOptionItem :selected="filters.channel === 'slack'" @select="filters.channel = 'slack'">
                    {{ t('integrations.inbox.channelSlack') }}
                  </FilterOptionItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:bg-secondary/50 hover:text-foreground dark:hover:bg-secondary/50"
                :title="t('inbox.refresh')"
                :aria-label="t('inbox.refresh')"
                :disabled="loading"
                @click="refreshList()"
              >
                <Icon name="lucide:refresh-cw" size="15" :class="loading ? 'animate-spin' : ''" />
              </Button>
            </div>
          </div>

          <form v-if="searchOpen && !isMentions" class="relative mt-2" @submit.prevent="refreshList()" @keydown.esc="closeSearch">
            <Input
              v-model="filters.q"
              autofocus
              :placeholder="t('inbox.search')"
              :aria-label="t('inbox.search')"
              class="h-8 pr-8 text-xs"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="absolute right-0 top-0 size-8 hover:bg-secondary/50 hover:text-foreground"
              :title="t('inbox.cancel')"
              :aria-label="t('inbox.cancel')"
              @click="closeSearch"
            >
              <Icon name="lucide:x" size="13" />
            </Button>
          </form>

          <div class="mt-2 flex min-w-0 items-center justify-between gap-1 text-xs">
            <template v-if="isMentions">
              <span class="py-1.5 tabular-nums">
                {{
                  mentionFilter === 'unread'
                    ? t('inbox.mentionsUnreadCount', { count: mentionRows.length })
                    : t('inbox.mentionsConversationsCount', { count: mentionRows.length })
                }}
              </span>
              <div class="inline-flex rounded-md bg-secondary/60 p-0.5">
                <button
                  v-for="choice in ['all', 'unread'] as const"
                  :key="choice"
                  type="button"
                  class="rounded px-2 py-1"
                  :class="mentionFilter === choice ? 'bg-card font-semibold shadow-xs' : 'text-muted-foreground'"
                  @click="mentionFilter = choice"
                >
                  {{ choice === 'all' ? t('inbox.mentionsFilterAll') : t('inbox.mentionsFilterUnread') }}
                </button>
              </div>
            </template>

            <template v-else-if="selecting">
              <div class="flex items-center gap-2 py-1">
                <button
                  type="button"
                  role="checkbox"
                  :aria-checked="allChecked"
                  :aria-label="t('inbox.selectAll')"
                  class="grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors"
                  :class="allChecked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50 bg-card'"
                  @click="toggleCheckAll"
                >
                  <Icon v-if="allChecked" name="lucide:check" size="11" />
                </button>
                <span class="font-semibold tabular-nums">{{ t('inbox.selectedCount', { count: selectedRows.length }) }}</span>
              </div>
              <div class="flex items-center gap-0.5">
                <DropdownMenu>
                  <DropdownMenuTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-7 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      :disabled="bulkBusy"
                      :title="t('inbox.assignSelected', { count: selectedRows.length })"
                      :aria-label="t('inbox.assignSelected', { count: selectedRows.length })"
                    >
                      <Icon name="lucide:user-round-plus" size="14" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" class="w-52">
                    <DropdownMenuLabel class="text-xs">
                      {{ t('inbox.assignSelected', { count: selectedRows.length }) }}
                    </DropdownMenuLabel>
                    <DropdownMenuItem class="gap-2 text-xs" @select="runBulkAction('assign', { assigneeUserId: currentUserId })">
                      <Icon name="lucide:user-round-check" size="14" />{{ t('inbox.assignToMe') }}
                    </DropdownMenuItem>
                    <DropdownMenuItem class="gap-2 text-xs" @select="runBulkAction('assign', { assigneeUserId: null })">
                      <Icon name="lucide:user-round-x" size="14" />{{ t('inbox.unassign') }}
                    </DropdownMenuItem>
                    <template v-if="canReassign">
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        v-for="member in members.filter((m) => m.id !== currentUserId)"
                        :key="member.id"
                        class="gap-2 text-xs"
                        @select="runBulkAction('assign', { assigneeUserId: member.id })"
                      >
                        <UserAvatar :author="{ ...member, isAnonymous: false }" :size="5" />
                        <span class="min-w-0 flex-1 truncate">{{ member.name || t('widget.messageStaff') }}</span>
                      </DropdownMenuItem>
                    </template>
                  </DropdownMenuContent>
                </DropdownMenu>

                <DropdownMenu>
                  <DropdownMenuTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-7 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      :disabled="bulkBusy"
                      :title="t('inbox.snoozeSelected')"
                      :aria-label="t('inbox.snoozeSelected')"
                    >
                      <Icon name="lucide:clock" size="14" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" class="w-48">
                    <DropdownMenuLabel class="text-xs">{{ t('inbox.snoozeSelected') }}</DropdownMenuLabel>
                    <DropdownMenuItem
                      v-for="choice in snoozeChoices"
                      :key="choice"
                      class="text-xs"
                      @select="runBulkAction('snooze', { wakeAt: wakeTime(choice), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })"
                    >
                      {{ t(`inbox.snoozeOptions.${choice}`) }}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                <Button
                  variant="ghost"
                  size="icon"
                  class="size-7 text-muted-foreground hover:bg-secondary hover:text-foreground"
                  :disabled="bulkBusy"
                  :title="t('inbox.closeSelected')"
                  :aria-label="t('inbox.closeSelected')"
                  @click="runBulkAction('close')"
                >
                  <Icon name="lucide:check-check" size="15" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-7 text-muted-foreground hover:bg-secondary hover:text-foreground"
                  :title="t('inbox.clearSelection')"
                  :aria-label="t('inbox.clearSelection')"
                  @click="checkedIds.clear()"
                >
                  <Icon name="lucide:x" size="14" />
                </Button>
              </div>
            </template>

            <template v-else>
              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    :aria-label="`${t('inbox.status')}: ${statusLabel(filters.status)}`"
                    class="flex min-w-0 items-center gap-1 rounded-md py-1.5 hover:bg-muted"
                  >
                    <b class="tabular-nums">{{ rows.length }}</b>
                    <span class="truncate">{{ statusLabel(filters.status) }}</span>
                    <Icon name="lucide:chevron-down" size="12" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuLabel>{{ t('inbox.status') }}</DropdownMenuLabel>
                  <FilterOptionItem
                    v-for="option in queueStatusOptions"
                    :key="option"
                    :selected="filters.status === option"
                    @select="pickStatus(option)"
                  >
                    {{ statusLabel(option) }}
                  </FilterOptionItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu v-if="queue === 'all'">
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    :aria-label="`${t('inbox.assignee')}: ${assigneeFilterLabel}`"
                    class="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1.5 hover:bg-muted"
                    :class="filters.assignee !== 'anyone' && 'font-semibold text-primary'"
                  >
                    <Icon name="lucide:user-round" size="12" class="shrink-0" />
                    <span class="truncate">{{ assigneeFilterLabel }}</span>
                    <Icon name="lucide:chevron-down" size="12" class="shrink-0" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" class="w-52">
                  <DropdownMenuLabel>{{ t('inbox.assignee') }}</DropdownMenuLabel>
                  <FilterOptionItem :selected="filters.assignee === 'anyone'" @select="filters.assignee = 'anyone'">
                    {{ t('inbox.anyAssignee') }}
                  </FilterOptionItem>
                  <FilterOptionItem :selected="filters.assignee === 'unassigned'" @select="filters.assignee = 'unassigned'">
                    {{ t('inbox.unassigned') }}
                  </FilterOptionItem>
                  <DropdownMenuSeparator />
                  <FilterOptionItem
                    v-for="member in members"
                    :key="member.id"
                    :selected="filters.assignee === member.id"
                    @select="filters.assignee = member.id"
                  >
                    <span class="flex items-center gap-2">
                      <UserAvatar :author="{ ...member, isAnonymous: false }" :size="5" />
                      {{
                        member.id === currentUserId
                          ? t('inbox.youSuffix', { name: member.name || t('widget.messageStaff') })
                          : member.name || t('widget.messageStaff')
                      }}
                    </span>
                  </FilterOptionItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    :aria-label="`${t('inbox.sortBy')}: ${t(`inbox.sorts.${activeSort}`)}`"
                    class="flex items-center gap-1 rounded-md px-1.5 py-1.5 hover:bg-muted"
                  >
                    <span class="truncate">{{ t(`inbox.sorts.${activeSort}`) }}</span>
                    <Icon name="lucide:chevron-down" size="12" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>{{ t('inbox.sortBy') }}</DropdownMenuLabel>
                  <FilterOptionItem
                    v-for="field in sortOptions"
                    :key="field"
                    :selected="activeSort === field"
                    @select="activeSort = field"
                  >
                    {{ t(`inbox.sorts.${field}`) }}
                  </FilterOptionItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </template>
          </div>
          <div v-if="!isMentions && filters.channel !== 'all'" class="mt-2 flex items-center gap-1.5">
            <span class="inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-[11px] font-medium text-primary">
              <span>{{ t('integrations.inbox.channelChip', { channel: channelFilterLabel }) }}</span>
              <button
                type="button"
                class="ml-0.5 rounded-full p-0.5 hover:bg-primary/15"
                :aria-label="t('inbox.clearFilters')"
                @click="filters.channel = 'all'"
              >
                <Icon name="lucide:x" size="10" />
              </button>
            </span>
          </div>
        </div>

        <div ref="listContainer" class="min-h-0 flex-1 overflow-y-auto" @scroll.passive="scheduleListPreviewTranslate">
          <div v-if="loading && !(isMentions ? mentionRows.length : rows.length)" role="status" class="flex items-center justify-center py-16">
            <div class="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            <span class="sr-only">{{ t('inbox.loading') }}</span>
          </div>

          <template v-else-if="isMentions">
            <div v-if="!mentionRows.length && !error" class="flex flex-col items-center px-6 py-16 text-center text-muted-foreground">
              <Icon name="lucide:at-sign" size="40" class="mb-4 opacity-50" />
              <p class="font-medium text-foreground">
                {{ mentionFilter === 'unread' ? t('inbox.mentionsEmptyUnread') : t('inbox.mentionsEmpty') }}
              </p>
              <p class="mt-1 text-xs leading-relaxed">{{ t('inbox.mentionsEmptyHint') }}</p>
            </div>
            <button
              v-for="item in mentionRows"
              :key="item.mentionId"
              type="button"
              class="flex w-full items-start gap-3 border-b border-l-2 px-4 py-3.5 text-left transition-colors hover:bg-secondary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              :class="selected === item.conversation.id ? 'border-l-primary bg-primary/5' : 'border-l-transparent'"
              @click="select(item.conversation.id, item.itemId)"
            >
              <UserAvatar :author="{ ...item.author, isAnonymous: false }" :size="9" />
              <div class="min-w-0 flex-1">
                <div class="flex min-w-0 items-center gap-2">
                  <span class="min-w-0 flex-1 truncate text-[13px] leading-5" :class="item.readAt ? 'font-medium' : 'font-bold'">
                    {{ t('inbox.mentionedYouTitle', { name: item.author.name || t('widget.messageStaff') }) }}
                  </span>
                  <time class="shrink-0 text-[10px] text-muted-foreground" :datetime="item.createdAt">
                    {{ time(item.createdAt) }}
                  </time>
                  <span class="inline-flex size-2 shrink-0">
                    <span v-if="!item.readAt" class="size-2 rounded-full bg-primary" role="img" :aria-label="t('inbox.unread')" />
                  </span>
                </div>
                <p class="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{{ item.noteText }}</p>
                <p class="mt-1.5 flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
                  <Icon name="lucide:message-square" size="11" class="shrink-0" />
                  <span class="truncate">{{ item.conversation.title || t('inbox.title') }} · {{ authorName(item.customer) }}</span>
                </p>
              </div>
            </button>
            <Button v-if="mentionNextCursor" variant="ghost" class="w-full text-xs" :disabled="loading" @click="refreshList(true)">
              {{ t('inbox.loadMore') }}
            </Button>
          </template>

          <template v-else>
            <div v-if="!rows.length && !error" class="flex flex-col items-center justify-center px-5 py-16 text-center text-muted-foreground">
              <Icon :name="filters.q.trim() ? 'lucide:search-x' : 'lucide:inbox'" size="44" class="mb-4 opacity-50" />
              <p class="text-base font-medium text-foreground">{{ t('inbox.empty') }}</p>
              <p v-if="hasFilters" class="mt-1 text-xs">
                {{ t(filters.q.trim() ? 'dashboard.feedback.searchNoMatchHint' : 'dashboard.feedback.noResultsHint') }}
              </p>
              <button
                v-if="hasFilters"
                type="button"
                class="mt-4 h-8 rounded-lg border border-border px-3 text-xs font-bold transition-colors hover:border-primary hover:text-primary"
                @click="resetFilters"
              >
                {{ t('inbox.clearFilters') }}
              </button>
            </div>

            <div
              v-for="row in rows"
              :key="row.id"
              role="button"
              tabindex="0"
              class="group flex w-full cursor-pointer items-center gap-3 border-b border-l-2 px-4 py-3.5 text-left transition-colors hover:bg-secondary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              :class="selected === row.id ? 'border-l-primary bg-primary/5' : 'border-l-transparent'"
              :aria-current="selected === row.id ? 'true' : undefined"
              :aria-label="`${authorName(row.customer)}: ${rowPreviewText(row)}`"
              :data-inbox-conversation-id="row.id"
              data-inbox-conversation
              @click="select(row.id)"
              @contextmenu.prevent="rowMenus.get(row.id)?.openMenu()"
              @keydown.enter.self="select(row.id)"
              @keydown.space.self.prevent="select(row.id)"
            >
              <div class="relative grid size-9 shrink-0 place-items-center" @click.stop>
                <div class="relative group-hover:!hidden group-focus-within:!hidden" :class="selecting && '!hidden'">
                  <UserAvatar :author="row.customer" :size="9" />
                  <span
                    v-if="row.channel === 'slack'"
                    class="absolute -bottom-0.5 -right-0.5 grid size-4 place-items-center rounded-full border border-border bg-card shadow-xs"
                    :title="row.slackChannelName || 'Slack'"
                  >
                    <SlackLogo class="size-2.5" />
                  </span>
                </div>
                <button
                  type="button"
                  role="checkbox"
                  :aria-checked="checkedIds.has(row.id)"
                  :aria-label="row.title || t('inbox.title')"
                  class="hidden size-5 place-items-center rounded-[5px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:!grid group-focus-within:!grid"
                  :class="[
                    selecting && '!grid',
                    checkedIds.has(row.id)
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-muted-foreground/45 bg-card hover:border-primary/70',
                  ]"
                  @click.stop="toggleCheck(row.id)"
                >
                  <Icon v-if="checkedIds.has(row.id)" name="lucide:check" size="12" />
                </button>
              </div>
              <div class="min-w-0 flex-1">
                <div class="flex min-w-0 items-center gap-2">
                  <span
                    class="min-w-0 flex-1 truncate text-[13px] leading-5"
                    :class="isUnread(row.id) ? 'font-bold' : 'font-medium'"
                    data-inbox-preview
                  >
                    {{ rowPreviewText(row) }}
                  </span>
                  <InboxRowMenu
                    :ref="(el) => setRowMenuRef(row.id, el)"
                    :conversation="row"
                    :members="members"
                    :current-user-id="currentUserId"
                    :can-reassign="canReassign"
                    :snooze-choices="snoozeChoices"
                    :time-label="time(row.staffActivityAt || row.lastMessageAt)"
                    :datetime="row.staffActivityAt || row.lastMessageAt"
                    :unread="isUnread(row.id)"
                    @assign="
                      executeRowAction(row, 'assign', {
                        assigneeUserId: $event,
                        ...(!row.assignee && $event === currentUserId ? { expectedAssigneeUserId: null } : {}),
                      })
                    "
                    @takeover="executeRowAction(row, 'takeover')"
                    @snooze="executeRowAction(row, 'snooze', { wakeAt: wakeTime($event), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })"
                    @resume="executeRowAction(row, 'resume')"
                    @priority="executeRowAction(row, 'set_priority', { priority: $event })"
                    @close="closeRowConversation(row)"
                    @mention="startMentionOnConversation(row.id, $event)"
                    @handoff="handOffConversation(row)"
                  />
                </div>
                <div class="mt-1.5 flex min-w-0 items-center gap-2" data-inbox-labels>
                  <InboxStatusBadge :status="row.status" />
                  <span
                    v-if="queue === 'unassigned' && row.waitingSince"
                    class="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
                  >
                    <Icon name="lucide:hourglass" size="11" />{{ t('inbox.waiting', { duration: waitLabel(row.waitingSince) }) }}
                  </span>
                  <span
                    v-if="queue === 'mine' || queue === 'all'"
                    class="inline-flex min-w-0 items-center gap-1 truncate text-[10px] text-muted-foreground"
                  >
                    <Icon v-if="row.status === 'ai_handling'" name="lucide:bot" size="11" />
                    <UserAvatar v-else-if="row.assignee" :author="{ ...row.assignee, isAnonymous: false }" :size="4" />
                    <Icon v-else name="lucide:user-round" size="11" />
                    {{
                      row.status === 'ai_handling'
                        ? t('inbox.aiAgent')
                        : row.assignee
                          ? row.assignee.id === currentUserId
                            ? t('inbox.you')
                            : row.assignee.name || t('widget.messageStaff')
                          : t('inbox.unassigned')
                    }}
                  </span>
                  <span class="ml-auto flex shrink-0 items-center gap-1.5">
                    <Icon
                      v-if="row.hasUnreadMention || hasUnreadMention(row.id)"
                      name="lucide:at-sign"
                      size="13"
                      class="text-primary"
                      :title="t('inbox.mentionedYou')"
                      :aria-label="t('inbox.mentionedYou')"
                    />
                    <Icon
                      v-if="row.priority === 'high'"
                      name="lucide:flag"
                      mode="svg"
                      size="14"
                      class="text-primary [&_path]:fill-current"
                      :aria-label="t('inbox.high')"
                      data-inbox-priority
                    />
                  </span>
                </div>
              </div>
            </div>
            <Button v-if="nextCursor" variant="ghost" class="w-full text-xs" :disabled="loading" @click="refreshList(true)">
              {{ t('inbox.loadMore') }}
            </Button>
          </template>
        </div>
      </section>

      <div v-if="!selected" class="hidden flex-1 place-items-center bg-card p-10 md:grid">
        <div class="max-w-[460px] text-center">
          <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-secondary text-primary">
            <Icon name="lucide:messages-square" size="26" />
          </div>
          <p class="text-lg font-bold leading-[26px]">{{ t('inbox.title') }}</p>
          <p class="mt-2 text-sm leading-[22px] text-muted-foreground">{{ t('inbox.select') }}</p>
        </div>
      </div>

      <section v-else-if="detail" class="@container/thread flex min-w-0 flex-1 flex-col" data-inbox-thread>
        <header
          class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b border-border bg-card px-3 py-2 sm:px-4"
          :class="hasThreadTranslations ? 'min-h-14' : 'h-14'"
        >
          <div
            class="flex min-w-0 flex-1 items-center gap-2"
            :class="{ '@max-[36rem]/thread:basis-full': hasThreadTranslations }"
          >
            <Button
              variant="ghost"
              size="icon"
              class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground md:hidden"
              :title="t('inbox.back')"
              :aria-label="t('inbox.back')"
              @click="clearSelection"
            >
              <Icon name="lucide:arrow-left" size="16" />
            </Button>
            <h2
              class="min-w-0 flex-1 truncate font-heading text-sm font-semibold"
              :title="threadTitle"
            >
              {{ threadTitle }}
            </h2>
            <span class="inline-flex shrink-0" tabindex="0" :title="statusHint" :aria-label="statusHint">
              <InboxStatusBadge :status="detail.conversation.status" class="h-8 px-2 text-xs" />
            </span>
          </div>
          <Button
            v-if="hasThreadTranslations"
            type="button"
            variant="outline"
            size="sm"
            data-testid="inbox-toggle-originals"
            class="h-8 cursor-pointer gap-1.5 border-input px-2.5 text-xs text-foreground hover:bg-secondary"
            :title="threadTranslationAction"
            @click="toggleShowAllOriginals"
          >
            <Icon name="lucide:languages" size="16" />
            {{ threadTranslationAction }}
          </Button>
          <DropdownMenu v-if="detailCanSnooze">
            <DropdownMenuTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                :disabled="activeAction !== null"
                :title="t('inbox.snooze')"
                :aria-label="t('inbox.snooze')"
              >
                <Icon name="lucide:clock" size="16" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-72">
              <DropdownMenuLabel class="text-xs">{{ t('inbox.snooze') }}</DropdownMenuLabel>
              <DropdownMenuItem
                v-for="choice in snoozeChoices"
                :key="choice"
                class="group flex justify-between gap-4 py-2 text-xs focus:text-foreground"
                @select="command('snooze', { wakeAt: wakeTime(choice), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })"
              >
                <span>{{ t(`inbox.snoozeOptions.${choice}`) }}</span>
                <span class="text-[10px] text-muted-foreground group-focus:text-foreground/80">{{ date(wakeTime(choice)) }}</span>
              </DropdownMenuItem>
              <template v-if="!detail.conversation.assignee">
                <DropdownMenuSeparator />
                <p class="px-2 py-1 text-[11px] text-muted-foreground">{{ t('inbox.snoozeAssignsToYou') }}</p>
              </template>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            v-if="detailManageable && detail.conversation.status === 'snoozed'"
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
            :disabled="activeAction !== null"
            :title="t('inbox.resume')"
            :aria-label="t('inbox.resume')"
            @click="command('resume')"
          >
            <Icon name="lucide:play" size="16" />
          </Button>
          <Button
            v-if="detailCanClose"
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
            :disabled="activeAction !== null"
            :title="t('inbox.close')"
            :aria-label="t('inbox.close')"
            @click="closeConversation"
          >
            <Icon name="lucide:check-check" size="17" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
            :class="(wide && showDetails) || drawer ? 'bg-primary/10 text-primary' : ''"
            :title="t((wide && showDetails) || drawer ? 'inbox.hideDetails' : 'inbox.showDetails')"
            :aria-label="t((wide && showDetails) || drawer ? 'inbox.hideDetails' : 'inbox.showDetails')"
            @click="wide ? (showDetails = !showDetails) : (drawer = true)"
          >
            <Icon name="lucide:panel-right" size="16" />
          </Button>
        </header>

        <div
          ref="timeline"
          class="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-4 sm:p-5"
          data-inbox-timeline
          @scroll.passive="handleTimelineScroll"
        >
          <div v-if="detail.nextBeforeSeq" class="text-center">
            <Button variant="ghost" size="sm" class="text-xs" @click="loadDetail(selected!, true)">
              {{ t('inbox.earlier') }}
            </Button>
          </div>

          <article v-for="item in visibleItems" :key="item.id" :data-inbox-message="item.id">
            <template v-if="item.authorType === 'system'">
              <div
                v-if="customerHandoff(item.content)"
                class="flex items-start gap-2.5"
              >
                <div class="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                  <Icon name="lucide:bot" size="14" />
                </div>
                <div class="min-w-0 max-w-[85%]">
                  <div
                    class="w-fit max-w-full rounded-xl rounded-tl-sm border border-border bg-secondary/50 px-3.5 py-2.5 text-[13px] font-normal leading-relaxed"
                    dir="auto"
                    data-handoff-message
                  >
                    {{ customerConfirmation(item.content) }}
                  </div>
                  <div class="mt-1.5 flex items-center gap-1 px-0.5 text-[10px] text-muted-foreground">
                    <span class="font-semibold text-foreground dark:text-white">{{ t('widget.messageAI') }}</span>
                    <span aria-hidden="true">·</span>
                    <time :datetime="item.createdAt">{{ time(item.createdAt) }}</time>
                  </div>
                </div>
              </div>
              <template v-for="(part, index) in item.content.parts" :key="index">
                <div v-if="part.type === 'contact_collect'" class="flex items-start gap-2.5" data-inbox-contact-collect>
                  <div class="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary"><Icon name="lucide:mail" size="14" /></div>
                  <div class="min-w-0 max-w-[85%]">
                    <div class="w-fit max-w-md rounded-xl rounded-tl-sm border border-border bg-secondary/40 px-3.5 py-2.5 text-[13px] leading-relaxed">
                      <div class="flex flex-wrap items-center gap-2">
                        <Icon :name="detail.customer.contactEmail ? 'lucide:mail-check' : 'lucide:mail'" size="14" class="text-muted-foreground shrink-0" />
                        <span class="font-semibold text-xs text-foreground">
                          {{ t(detail.customer.contactEmail ? 'inbox.contactCollect.submittedTitle' : 'inbox.contactCollect.waitingTitle') }}
                        </span>
                        <span class="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {{ t(detail.customer.contactEmail ? 'inbox.contactCollect.submittedBadge' : 'inbox.contactCollect.waitingBadge') }}
                        </span>
                      </div>
                      <p v-if="detail.customer.contactEmail" class="mt-1.5 text-xs font-medium text-foreground break-all">
                        {{ detail.customer.contactEmail }}
                      </p>
                      <p v-else class="mt-1 text-[11px] text-muted-foreground">
                        {{ t('inbox.contactCollect.waitingDesc') }}
                      </p>
                    </div>
                    <div class="mt-1.5 flex items-center gap-1 px-0.5 text-[10px] text-muted-foreground">
                      <span class="font-semibold text-foreground dark:text-white">{{ t('inbox.contactCollect.systemAuthor') }}</span><span aria-hidden="true">·</span><time :datetime="item.createdAt">{{ time(item.createdAt) }}</time>
                    </div>
                  </div>
                </div>
                <div v-else-if="part.type === 'system_event' && showSystemNotice(part)" class="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 py-1 text-center text-[11px] leading-relaxed text-muted-foreground">
                  <details v-if="part.kind === 'handoff' && part.rule" class="min-w-0 max-w-full">
                    <summary class="cursor-pointer list-none underline decoration-dotted underline-offset-4">
                      {{ handoffNotice(part) }}
                    </summary>
                    <p class="mt-2 max-w-prose whitespace-normal break-words text-left">
                      {{ (locale === 'zh' || locale === 'zh-TW') && part.rule.scenarioZh ? part.rule.scenarioZh : part.rule.scenario }}
                    </p>
                  </details>
                  <span v-else-if="part.kind === 'handoff'">{{ handoffNotice(part) }}</span>
                  <span v-else>{{ systemNoticeText(part, item.author) }}</span>
                  <time :datetime="item.createdAt" class="text-[10px] opacity-75">{{ time(item.createdAt) }}</time>
                </div>
              </template>
            </template>

            <div
              v-else-if="item.authorType === 'internal_note'"
              class="flex flex-row-reverse items-start gap-2.5"
              data-inbox-internal-note
            >
              <UserAvatar :author="item.author" :size="6" />
              <div class="min-w-0 max-w-[85%]">
                <div
                  class="ml-auto w-fit max-w-full rounded-lg border border-amber-300/75 bg-amber-50 px-3.5 py-3 text-amber-950 transition-colors dark:border-amber-800/70 dark:bg-amber-950/70 dark:text-amber-100"
                  :class="highlightItemId === item.id && 'inbox-mention-flash'"
                >
                  <div class="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                    <span class="inline-flex items-center gap-1.5">
                      <b>{{ t('inbox.internalNote') }}</b>
                      <span aria-hidden="true">·</span>
                      <span>{{ item.author?.name || t('widget.messageStaff') }}</span>
                      <span aria-hidden="true">·</span>
                      <time :datetime="item.createdAt">{{ time(item.createdAt) }}</time>
                    </span>
                    <span
                      v-if="noteMentionsOf(item.content).some((m) => m.userId === currentUserId)"
                      class="ml-auto inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary"
                    >
                      {{ t('inbox.mentionedYou') }}
                    </span>
                    <Button
                      v-if="noteMentionsOf(item.content).some((m) => m.userId === currentUserId) && detailCanQuickClaim"
                      size="sm"
                      class="h-6 gap-1 px-2 text-[11px]"
                      :disabled="busy"
                      @click="command('assign', { assigneeUserId: currentUserId, expectedAssigneeUserId: null })"
                    >
                      <Icon name="lucide:user-round-check" size="12" />{{ t('inbox.assignToMe') }}
                    </Button>
                  </div>
                  <p class="whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                    <template v-for="(seg, idx) in noteSegments(item.content)" :key="idx">
                      <span
                        v-if="seg.mention"
                        class="rounded px-1 font-semibold"
                        :class="seg.mention.userId === currentUserId ? 'bg-primary/15 text-primary' : 'bg-amber-200/75 dark:bg-amber-800'"
                      >
                        {{ seg.text }}
                      </span>
                      <template v-else>{{ seg.text }}</template>
                    </template>
                  </p>
                </div>
              </div>
            </div>

            <div v-else class="group/msg flex items-start gap-2.5" :class="item.authorType === 'staff' ? 'flex-row-reverse' : ''">
              <div
                v-if="item.authorType === 'agent'"
                class="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary"
              >
                <Icon name="lucide:bot" size="14" />
              </div>
              <UserAvatar v-else :author="item.author || (item.authorType === 'customer' ? detail.customer : null)" :size="6" />
              <div class="min-w-0 max-w-[85%]">
                <div class="flex items-center gap-1.5" :class="item.authorType === 'staff' ? 'flex-row-reverse' : ''">
                  <div
                    class="min-w-0 w-fit max-w-full rounded-xl border border-border px-3.5 py-2.5 text-[13px] leading-relaxed"
                    :class="
                      item.authorType === 'staff'
                        ? 'rounded-tr-sm bg-primary/5'
                        : item.authorType === 'agent'
                          ? 'rounded-tl-sm bg-secondary/50'
                          : 'rounded-tl-sm bg-card'
                    "
                  >
                    <WidgetEmbedParts
                      v-if="itemShowsTranslation(item)"
                      :content="{ parts: item.translation!.translatedParts }"
                      :plain-text="item.authorType !== 'agent'"
                      @feedback="openFeedback($event)"
                      @article="openArticle"
                    />
                    <WidgetEmbedParts
                      v-else
                      :content="item.content"
                      :plain-text="item.authorType !== 'agent'"
                      @feedback="openFeedback($event)"
                      @article="openArticle"
                    />
                  </div>
                  <DropdownMenu v-if="(item.authorType === 'customer' || itemHasLanguageMenu(item)) && !translatingItemIds.has(item.id)">
                    <DropdownMenuTrigger as-child>
                      <button
                        type="button"
                        class="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground/80 opacity-0 transition-opacity hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                        :aria-label="item.authorType === 'customer' ? t('integrations.inbox.linkFeedback') : itemLangMenuText(item)"
                        :title="item.authorType === 'customer' ? t('integrations.inbox.linkFeedback') : itemLangMenuText(item)"
                      >
                        <Icon name="lucide:more-horizontal" size="14" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent :align="item.authorType === 'staff' ? 'end' : 'start'" class="min-w-[200px]">
                      <DropdownMenuItem
                        v-if="item.authorType === 'customer'"
                        class="gap-2 text-xs"
                        @select="openLinkFeedbackModal(item)"
                      >
                        <Icon name="lucide:message-square-plus" size="13" class="text-muted-foreground" />
                        <span>{{ t('integrations.inbox.linkFeedback') }}</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator v-if="item.authorType === 'customer' && itemHasLanguageMenu(item)" />
                      <template v-if="itemHasLanguageMenu(item)">
                        <DropdownMenuItem
                          class="gap-2 text-xs"
                          :data-fdl-action="itemHasWorkingVersion(item) ? undefined : 'inbox_message_translate'"
                          :data-fdl-source="itemHasWorkingVersion(item) ? undefined : 'item'"
                          @select="toggleItemLanguageQuick(item)"
                        >
                          <Icon name="lucide:languages" size="13" class="text-muted-foreground" />
                          <span>{{ itemLangMenuText(item) }}</span>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <div class="flex items-center justify-between gap-2 px-2 py-1.5 text-xs">
                          <span class="text-muted-foreground">{{ t('multilingual.inbox.autoTranslateIncoming') }}</span>
                          <Switch
                            data-fdl-action="inbox_auto_translate_incoming_toggle"
                            data-fdl-source="item_menu"
                            :model-value="memberPref.autoTranslateIncoming"
                            @update:model-value="toggleAutoTranslateIncoming(Boolean($event))"
                          />
                        </div>
                      </template>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div
                  class="mt-1.5 flex items-center gap-1 px-0.5 text-[10px] text-muted-foreground"
                  :class="item.authorType === 'staff' ? 'justify-end' : ''"
                >
                  <span class="truncate font-semibold text-foreground dark:text-white">
                    {{
                      item.authorType === 'agent'
                        ? t('inbox.ai')
                        : item.authorType === 'staff'
                          ? item.author?.name
                            ? t('widget.messageStaffNamed', { name: item.author.name })
                            : t('widget.messageStaff')
                          : authorName(item.author || detail.customer)
                    }}
                  </span>
                  <span aria-hidden="true">·</span>
                  <time class="shrink-0" :datetime="item.createdAt">{{ time(item.createdAt) }}</time>
                  <template v-if="translatingItemIds.has(item.id)">
                    <span aria-hidden="true">·</span>
                    <Icon name="lucide:loader-2" size="10" class="animate-spin" />
                    <span>{{ t('multilingual.inbox.translating') }}</span>
                  </template>
                  <template v-else-if="itemHasLanguageMenu(item)">
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      data-testid="inbox-msg-lang-label"
                      class="inline-flex items-center gap-1 rounded text-muted-foreground transition-colors hover:text-foreground hover:underline"
                      @click="toggleItemLanguageQuick(item)"
                    >
                      <span>{{ itemLangLabelText(item) }}</span>
                    </button>
                  </template>
                </div>
              </div>
            </div>

            <div
              v-if="emailResults[item.id]?.status === 'failed'"
              role="status"
              class="mt-3 flex flex-wrap items-center justify-center gap-2 text-center text-[11px] text-muted-foreground"
            >
              <Icon name="lucide:mail" size="12" />
              <span>{{ emailSending[item.id] ? t('inbox.emailSending') : t('inbox.emailFailed') }}</span>
              <button
                v-if="emailResults[item.id]!.canRetry"
                class="rounded-sm font-semibold text-primary underline underline-offset-4 hover:opacity-80"
                @click="retryEmail(item.id)"
              >
                {{ t('inbox.retryEmail') }}
              </button>
            </div>
          </article>
        </div>

        <InboxComposer
          v-if="detail.conversation.status !== 'closed'"
          ref="composerRef"
          :conversation="detail.conversation"
          :members="members"
          :current-user-id="currentUserId"
          :can-reassign="canReassign"
          :reply-draft="replyDraft"
          :note-draft="noteDraft"
          :mode="activeComposerMode"
          :images="images"
          :uploading="uploading"
          :sending="sending"
          :note-sending="noteSending"
          :busy="busy"
          :active-action="activeAction"
          :delivery-mode="deliveryMode"
          :snoozed-time-label="date(detail.conversation.stateDueAt)"
          :takeover-pulse="takeoverPulse"
          :customer-locale="effectiveCustomerLocale"
          :working-locale="workingLocale"
          :auto-translate-replies="memberPref.autoTranslateReplies"
          @update:reply-draft="replyDraft = $event"
          @update:note-draft="noteDraft = $event"
          @update:mode="activeComposerMode = $event"
          @update:delivery-mode="deliveryMode = $event"
          @send-reply="command('reply', $event ? { translationCache: $event } : {})"
          @send-note="sendInternalNote"
          @takeover="command('takeover')"
          @takeover-assignee="command('takeover_assignee')"
          @upload-files="uploadFiles"
          @remove-image="draftImages[selected!]?.splice($event, 1)"
          @point-takeover="pointToTakeover"
          @pulse-end="takeoverPulse = false"
          @toggle-auto-translate-replies="toggleAutoTranslateReplies"
        />
      </section>

      <div v-else role="status" class="flex flex-1 items-center justify-center bg-card py-16">
        <div class="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        <span class="sr-only">{{ t('inbox.loading') }}</span>
      </div>

      <aside
        v-if="detail && wide && showDetails"
        class="w-64 shrink-0 overflow-y-auto border-l border-border bg-card 2xl:w-72"
        data-inbox-details
      >
        <InboxCustomerDetails
          :customer="detail.customer"
          :conversation="detailConversationWithLocale!"
          :members="members"
          :current-user-id="currentUserId"
          :can-reassign="canReassign"
          :can-manage="detailManageable"
          :feedbacks="feedbacks"
          :busy="busy"
          :has-more="feedbacks.length < feedbackTotal"
          @assign="command('assign', { assigneeUserId: $event, ...(!detail.conversation.assignee && $event === currentUserId ? { expectedAssigneeUserId: null } : {}) })"
          @takeover="command('takeover')"
          @resume="command('resume')"
          @mention="startMentionOnConversation(detail.conversation.id, $event)"
          @handoff="handOffConversation(detail.conversation)"
          @priority="command('set_priority', { priority: $event })"
          @feedback="openFeedback($event)"
          @more="loadFeedback(true)"
        />
      </aside>
    </div>

    <PostDetailModal v-model:open="feedbackOpen" :slug="feedbackSlug" @updated="loadFeedback()" />
    <InboxLinkFeedbackModal
      v-if="detail"
      v-model:open="linkFeedbackOpen"
      :conversation-id="detail.conversation.id"
      :message="linkFeedbackMessage"
      :subtitle="[detail.conversation.slackChannelName, authorName(linkFeedbackMessage?.author || detail.customer)].filter(Boolean).join(' · ')"
      @linked="loadFeedback()"
    />
    <Sheet v-model:open="drawer">
      <SheetContent side="right" class="overflow-y-auto p-0">
        <SheetTitle class="sr-only">{{ t('inbox.customerDetails') }}</SheetTitle>
        <SheetDescription class="sr-only">{{ t('inbox.customer') }}</SheetDescription>
        <InboxCustomerDetails
          v-if="detail"
          :customer="detail.customer"
          :conversation="detailConversationWithLocale!"
          :members="members"
          :current-user-id="currentUserId"
          :can-reassign="canReassign"
          :can-manage="detailManageable"
          :feedbacks="feedbacks"
          :busy="busy"
          :has-more="feedbacks.length < feedbackTotal"
          @assign="command('assign', { assigneeUserId: $event, ...(!detail.conversation.assignee && $event === currentUserId ? { expectedAssigneeUserId: null } : {}) })"
          @takeover="command('takeover')"
          @resume="command('resume')"
          @mention="drawer = false; startMentionOnConversation(detail.conversation.id, $event)"
          @handoff="drawer = false; handOffConversation(detail.conversation)"
          @priority="command('set_priority', { priority: $event })"
          @feedback="openFeedback($event); drawer = false"
          @more="loadFeedback(true)"
        />
      </SheetContent>
    </Sheet>
  </div>
</template>

<style scoped>
.inbox-mention-flash { animation: inbox-mention-flash 2s ease-out; }
@keyframes inbox-mention-flash {
  0%, 35% { background-color: rgb(254 243 199); border-color: rgb(245 158 11); }
  100% { background-color: rgb(255 251 235); border-color: rgb(252 211 77 / 0.75); }
}
@media (prefers-reduced-motion: reduce) {
  .inbox-mention-flash { animation-duration: 0.01s; }
}
</style>
