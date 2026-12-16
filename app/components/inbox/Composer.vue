<script setup lang="ts">
import type { InboxConversation, InboxMember } from '#layers/feedlog/shared/inbox/types'
import {
  formatLanguageShortBadge,
  formatLocaleDisplayName,
  normalizeLanguageCode,
  normalizeLocale,
  type LocaleCode,
} from '#layers/feedlog/shared/constants/locales'
import type { Component } from 'vue'
import { useStorage } from '@vueuse/core'
import { toast } from 'vue-sonner'
import ComposerToolButton from '#layers/feedlog/app/components/inbox/ComposerToolButton.vue'
import ComposerAiAssistMenu from '#layers/feedlog/app/components/inbox/ComposerAiAssistMenu.vue'
import ComposerTranslateMenu from '#layers/feedlog/app/components/inbox/ComposerTranslateMenu.vue'
import type { RewriteAction } from '#layers/feedlog/shared/inbox/schemas'

export interface ReplyTranslationCache {
  locale: LocaleCode
  sourceLocale?: string
  text: string
}

const props = defineProps<{
  conversation: InboxConversation
  members: InboxMember[]
  currentUserId: string
  canReassign: boolean
  replyDraft: string
  noteDraft: string
  mode: 'reply' | 'note'
  images: { key: string }[]
  uploading: boolean
  sending: boolean
  noteSending: boolean
  busy: boolean
  activeAction: string | null
  deliveryMode: 'auto' | 'immediate'
  snoozedTimeLabel: string
  takeoverPulse: boolean
  customerLocale?: string | null
  workingLocale?: LocaleCode
  autoTranslateReplies?: boolean
}>()

const emit = defineEmits<{
  'update:replyDraft': [value: string]
  'update:noteDraft': [value: string]
  'update:mode': [value: 'reply' | 'note']
  'update:deliveryMode': [value: 'auto' | 'immediate']
  sendReply: [cache?: ReplyTranslationCache]
  sendNote: [mentionUserIds: string[]]
  takeover: []
  takeoverAssignee: []
  uploadFiles: [files: File[]]
  removeImage: [index: number]
  pointTakeover: []
  pulseEnd: []
  toggleAutoTranslateReplies: [enabled: boolean]
}>()

const { t, locale } = useI18n()
const replyInput = ref<HTMLTextAreaElement | null>(null)
const noteInput = ref<HTMLTextAreaElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const takeoverButton = ref<{ $el: HTMLElement } | null>(null)

const statusReplyable = computed(() => ['open', 'pending'].includes(props.conversation.status))
const isAiHandling = computed(() => props.conversation.status === 'ai_handling')
const takeoverPending = computed(() => isAiHandling.value && !!props.conversation.takeoverPending)
const assignedToOther = computed(
  () => statusReplyable.value && !!props.conversation.assignee && props.conversation.assignee.id !== props.currentUserId,
)
const replyAvailable = computed(
  () => isAiHandling.value || (statusReplyable.value && (!assignedToOther.value || props.canReassign)),
)
const canTypeReply = computed(() => statusReplyable.value && !assignedToOther.value)

const activeMode = computed<'reply' | 'note'>({
  get: () => (replyAvailable.value ? props.mode : 'note'),
  set: (value) => {
    if (value === 'reply' && !replyAvailable.value) return
    emit('update:mode', value)
  },
})

const assigneeName = computed(() => props.conversation.assignee?.name || t('widget.messageStaff'))

// ---- Composer tools & draft variants ----
// A tool rewrites the draft into a "variant" (translation today, AI rewrite later). The editor shows
// one text at a time; the variant header inside the input card switches Original <-> Result.
interface DraftVariant {
  toolId: string
  icon: string
  /** Header caption, e.g. "Translated to Japanese" */
  caption: string
  /** Result tab label, e.g. "Japanese" */
  label: string
  originalText: string
  originalLocale: LocaleCode | null
  resultText: string
  resultLocale: string
  stale: boolean
  action?: RewriteAction
}

/**
 * Toolbar registry. Each entry renders as a 32px ComposerToolButton; tools with `menu` open a
 * dropdown whose body is `menu` (must render a DropdownMenuContent). Add new tools (e.g. AI writing)
 * by appending an entry — the layout never changes.
 */
interface ComposerTool {
  id: string
  icon: string
  label: string
  active?: boolean
  indicator?: boolean
  loading?: boolean
  disabled?: boolean
  dropdown?: boolean
  run?: () => void
  menu?: Component
  menuProps?: Record<string, unknown>
}

const selectedReplyLocale = useStorage(
  () => `feedlog:inbox:reply-language:${props.currentUserId}:${props.conversation.id}`,
  '', undefined, { initOnMounted: true, writeDefaults: false, flush: 'sync' },
)
const effectiveWorkingLocale = computed<LocaleCode>(() => props.workingLocale ?? 'en')
const normalizedCustomerLocale = computed(() => normalizeLanguageCode(props.customerLocale))
const isCrossLanguageConversation = computed(() =>
  Boolean(normalizedCustomerLocale.value && normalizedCustomerLocale.value !== effectiveWorkingLocale.value),
)
const targetTranslateLocale = computed(() =>
  normalizeLanguageCode(selectedReplyLocale.value)
  ?? (isCrossLanguageConversation.value ? normalizedCustomerLocale.value : null),
)
const targetLabel = computed(() => targetTranslateLocale.value
  ? t('multilingual.inbox.translateTo', { lang: localeDisplay(targetTranslateLocale.value) })
  : t('multilingual.inbox.chooseTargetLang'))
const openToolMenu = ref<string | null>(null)
const pendingTranslation = shallowRef<AbortController | null>(null)
const translatingDraft = computed(() => pendingTranslation.value !== null)
const pendingRewrite = shallowRef<AbortController | null>(null)
const rewritingAction = ref<RewriteAction | null>(null)
const rewritingDraft = computed(() => pendingRewrite.value !== null)
const draftVariant = ref<DraftVariant | null>(null)
const activeView = ref<'original' | 'result'>('original')
let replacingWholeResult = false

function cancelDraftTranslation() {
  pendingTranslation.value?.abort()
  pendingTranslation.value = null
}
function cancelDraftRewrite() {
  pendingRewrite.value?.abort()
  pendingRewrite.value = null
  rewritingAction.value = null
}
onBeforeUnmount(() => {
  cancelDraftTranslation()
  cancelDraftRewrite()
})

const displayedReplyText = computed(() =>
  draftVariant.value && activeView.value === 'result'
    ? draftVariant.value.resultText
    : props.replyDraft,
)
const sendable = computed(() => !!displayedReplyText.value.trim() || props.images.length > 0)

watch(() => props.conversation.id, () => {
  cancelDraftTranslation()
  cancelDraftRewrite()
  draftVariant.value = null
  activeView.value = 'original'
  openToolMenu.value = null
})

watch(canTypeReply, (ok) => {
  if (!ok) {
    cancelDraftTranslation()
    cancelDraftRewrite()
  }
})

watch(targetTranslateLocale, (target, prev) => {
  if (prev && prev !== target) cancelDraftTranslation()
  if (draftVariant.value?.toolId === 'translate' && draftVariant.value.resultLocale !== target) {
    draftVariant.value = null
    activeView.value = 'original'
  }
}, { flush: 'sync' })

const dismissedNudgeConvIds = ref<Set<string>>(new Set())

function dismissTranslateNudge() {
  const next = new Set(dismissedNudgeConvIds.value)
  next.add(props.conversation.id)
  dismissedNudgeConvIds.value = next
}

const showTranslateNudge = computed(() =>
  canTypeReply.value
  && draftVariant.value?.toolId !== 'translate'
  && isCrossLanguageConversation.value
  && (!targetTranslateLocale.value || targetTranslateLocale.value === normalizedCustomerLocale.value)
  && !props.autoTranslateReplies
  && !dismissedNudgeConvIds.value.has(props.conversation.id),
)

function localeDisplay(code: string | null | undefined) {
  return formatLocaleDisplayName(code, locale.value)
}

const nudgeCustomerText = computed(() =>
  t('multilingual.inbox.nudgeCustomerLang', { lang: localeDisplay(props.customerLocale) }),
)
function enableCustomerLanguageTranslation() {
  if (!normalizedCustomerLocale.value) return
  selectedReplyLocale.value = normalizedCustomerLocale.value
  emit('toggleAutoTranslateReplies', true)
}
const replyPlaceholder = computed(() => {
  const assignmentHint = canTypeReply.value && !props.conversation.assignee ? t('inbox.sendingAssignsToYou') : ''
  if (props.autoTranslateReplies && targetTranslateLocale.value) {
    const translationHint = t('multilingual.inbox.replyAutoTranslatePlaceholder', { lang: localeDisplay(targetTranslateLocale.value) })
    return assignmentHint ? `${translationHint}\n${assignmentHint}` : translationHint
  }
  return assignmentHint || t('inbox.replyPlaceholder')
})

async function runTranslateDraft() {
  const sourceText = props.replyDraft.trim()
  const target = targetTranslateLocale.value
  if (!target || !sourceText || translatingDraft.value || !canTypeReply.value) return
  const conversationId = props.conversation.id
  const hadReplyFocus = import.meta.client && document.activeElement === replyInput.value
  const request = new AbortController()
  openToolMenu.value = null
  dismissTranslateNudge()
  pendingTranslation.value = request
  try {
    const res = await useApiFetch<{
      detectedSourceLocale: string | null
      fields: { text?: string }
    }>('/api/translations', {
      method: 'POST',
      signal: request.signal,
      body: {
        fields: { text: sourceText },
        targetLocale: target,
        format: 'text',
        maxLengths: { text: 4000 },
      },
    })
    const translated = (res.fields?.text ?? '').trim()
    if (!translated || request.signal.aborted || props.conversation.id !== conversationId || props.replyDraft.trim() !== sourceText || targetTranslateLocale.value !== target) return false
    if (translated === sourceText) {
      draftVariant.value = null
      activeView.value = 'original'
      return true
    }
    draftVariant.value = {
      toolId: 'translate',
      icon: 'lucide:languages',
      caption: t('multilingual.inbox.transformedTo', { lang: localeDisplay(target) }),
      label: localeDisplay(target),
      originalText: sourceText,
      originalLocale: normalizeLocale(res.detectedSourceLocale),
      resultText: translated,
      resultLocale: target,
      stale: false,
    }
    activeView.value = 'result'
    if (hadReplyFocus && document.activeElement !== replyInput.value) {
      focusReply()
    }
    return true
  } catch (e: unknown) {
    if (!request.signal.aborted) toast.error((e as { data?: { message?: string } })?.data?.message || t('multilingual.inbox.translateDraftFailed'))
  } finally {
    if (pendingTranslation.value === request) pendingTranslation.value = null
  }
}

watch(
  () => props.autoTranslateReplies,
  (enabled, prev) => {
    if (enabled && !prev && props.replyDraft.trim() && !draftVariant.value) {
      void runTranslateDraft()
    }
  },
)

async function promoteActiveVariantToDraft() {
  if (draftVariant.value && activeView.value === 'result' && draftVariant.value.resultText.trim()) {
    const promoted = draftVariant.value.resultText.trim()
    emit('update:replyDraft', promoted)
    draftVariant.value = null
    activeView.value = 'original'
    await nextTick()
  }
}

async function runRewrite(action: RewriteAction, fromOriginal = false) {
  if (!canTypeReply.value || rewritingDraft.value || translatingDraft.value || props.sending) return
  if (!fromOriginal) {
    await promoteActiveVariantToDraft()
  }
  const sourceText = props.replyDraft.trim()
  if (!sourceText) return
  const conversationId = props.conversation.id
  const hadReplyFocus = import.meta.client && document.activeElement === replyInput.value
  const request = new AbortController()
  openToolMenu.value = null
  pendingRewrite.value = request
  rewritingAction.value = action
  try {
    const res = await useApiFetch<{ text: string; unchanged: boolean }>(
      `/api/admin/inbox/conversations/${conversationId}/rewrite`,
      {
        method: 'POST',
        signal: request.signal,
        body: { action, text: sourceText, workingLocale: effectiveWorkingLocale.value },
      },
    )
    const rewritten = (res.text ?? '').trim()
    if (!rewritten || request.signal.aborted || !canTypeReply.value || props.conversation.id !== conversationId || props.replyDraft.trim() !== sourceText) return
    if (res.unchanged || rewritten === sourceText) {
      draftVariant.value = null
      activeView.value = 'original'
      toast(t('inbox.aiAssist.unchanged'))
      return
    }
    draftVariant.value = {
      toolId: 'ai-rewrite',
      icon: 'lucide:sparkles',
      caption: t(`inbox.aiAssist.caption.${action}`),
      label: t('inbox.aiAssist.suggestion'),
      originalText: sourceText,
      originalLocale: null,
      resultText: rewritten,
      resultLocale: '',
      stale: false,
      action,
    }
    activeView.value = 'result'
    if (hadReplyFocus && document.activeElement !== replyInput.value) {
      focusReply()
    }
  } catch (e: unknown) {
    if (!request.signal.aborted) {
      const code = (e as { data?: { data?: { code?: string }; code?: string } })?.data?.data?.code
        ?? (e as { data?: { code?: string } })?.data?.code
      const key = code === 'rate_limited'
        ? 'inbox.aiAssist.errors.rateLimited'
        : code === 'ai_assist_unconfigured'
          ? 'inbox.aiAssist.errors.unconfigured'
          : code === 'rewrite_too_long'
            ? 'inbox.aiAssist.errors.tooLong'
            : 'inbox.aiAssist.errors.failed'
      toast.error(t(key))
    }
  } finally {
    if (pendingRewrite.value === request) {
      pendingRewrite.value = null
      rewritingAction.value = null
    }
  }
}

function rerunVariant() {
  const variant = draftVariant.value
  if (!variant) return
  if (variant.toolId === 'translate') void runTranslateDraft()
  else if (variant.toolId === 'ai-rewrite' && variant.action) void runRewrite(variant.action, true)
}

function discardVariant(event?: MouseEvent) {
  const restoreKeyboardFocus = import.meta.client
    && event?.currentTarget instanceof HTMLElement
    && event.currentTarget.contains(document.activeElement)
  draftVariant.value = null
  activeView.value = 'original'
  if (restoreKeyboardFocus) focusReply()
}

function beforeReplyInput(event: InputEvent) {
  const input = event.target as HTMLTextAreaElement
  replacingWholeResult = activeView.value === 'result' && event.inputType.startsWith('insert')
    && input.selectionStart === 0 && input.selectionEnd === input.value.length
}

function handleReplyInput(val: string) {
  cancelDraftTranslation()
  cancelDraftRewrite()
  const newDraft = replacingWholeResult || !val.trim()
  replacingWholeResult = false
  if (!newDraft && draftVariant.value && activeView.value === 'result') {
    draftVariant.value.resultText = val
    draftVariant.value.originalLocale = null // The edited result no longer has a verified reverse translation.
    return
  }
  emit('update:replyDraft', val)
  if (newDraft) {
    draftVariant.value = null
    activeView.value = 'original'
  } else if (draftVariant.value) {
    draftVariant.value.originalText = val
    draftVariant.value.stale = true
  }
}

async function submitReply() {
  if (!canTypeReply.value || !sendable.value || props.uploading || props.sending || translatingDraft.value || rewritingDraft.value) return
  if (draftVariant.value?.toolId === 'ai-rewrite' && activeView.value === 'result' && props.autoTranslateReplies && targetTranslateLocale.value) {
    await promoteActiveVariantToDraft()
  }
  if (
    props.autoTranslateReplies
    && targetTranslateLocale.value
    && props.replyDraft.trim()
    && (activeView.value === 'original' || draftVariant.value?.stale)
  ) {
    if (!await runTranslateDraft()) return
  }
  if (draftVariant.value && activeView.value === 'result' && draftVariant.value.resultText.trim()) {
    const { originalLocale, originalText, resultLocale, stale } = draftVariant.value
    const cache: ReplyTranslationCache | undefined = originalLocale && originalLocale !== resultLocale && !stale
      ? { locale: originalLocale, sourceLocale: resultLocale, text: originalText }
      : undefined
    emit('update:replyDraft', draftVariant.value.resultText.trim())
    draftVariant.value = null
    activeView.value = 'original'
    void nextTick(() => emit('sendReply', cache))
    return
  }
  draftVariant.value = null
  activeView.value = 'original'
  emit('sendReply', undefined)
}

const composerTools = computed<ComposerTool[]>(() => [
  {
    id: 'attach',
    icon: 'lucide:image',
    label: t('widget.attachImage'),
    disabled: props.sending || props.uploading,
    run: () => fileInput.value?.click(),
  },
  {
    id: 'ai-assist',
    icon: 'lucide:sparkles',
    label: t('inbox.aiAssist.button'),
    active: draftVariant.value?.toolId === 'ai-rewrite',
    loading: rewritingDraft.value,
    disabled: props.sending || translatingDraft.value,
    dropdown: true,
    menu: ComposerAiAssistMenu,
    menuProps: {
      disabled: !displayedReplyText.value.trim() || rewritingDraft.value || translatingDraft.value || props.sending,
      onSelect: (action: RewriteAction) => void runRewrite(action),
    },
  },
  {
    id: 'translate',
    icon: 'lucide:languages',
    label: translatingDraft.value ? t('multilingual.inbox.translating') : t('multilingual.editor.translate'),
    active: draftVariant.value?.toolId === 'translate',
    indicator: Boolean(props.autoTranslateReplies && targetTranslateLocale.value),
    loading: translatingDraft.value,
    disabled: props.sending || rewritingDraft.value,
    run: async () => {
      if (targetTranslateLocale.value) {
        if (draftVariant.value?.toolId === 'ai-rewrite') await promoteActiveVariantToDraft()
        void runTranslateDraft()
      } else {
        openToolMenu.value = 'translate'
      }
    },
    menu: ComposerTranslateMenu,
    menuProps: {
      targetLocale: targetTranslateLocale.value,
      customerLocale: props.customerLocale,
      autoTranslate: Boolean(props.autoTranslateReplies),
      onSelectTarget: async (code: string) => {
        selectedReplyLocale.value = code
        dismissTranslateNudge()
        if (draftVariant.value?.toolId === 'ai-rewrite') await promoteActiveVariantToDraft()
        if (props.replyDraft.trim()) void runTranslateDraft()
      },
      onToggleAuto: (enabled: boolean) => emit('toggleAutoTranslateReplies', enabled),
    },
  },
])

// @mention autocomplete for internal notes
const query = ref<string | null>(null)
const activeIndex = ref(0)

watch(activeMode, (mode) => {
  openToolMenu.value = null
  query.value = null
  if (mode === 'note') cancelDraftRewrite()
})
const mentionableMembers = computed(() =>
  props.members.filter((member) => member.id !== props.currentUserId && !!member.name),
)
const suggestions = computed(() => {
  if (query.value === null) return []
  const q = query.value.toLowerCase()
  return mentionableMembers.value.filter((member) => (member.name ?? '').toLowerCase().includes(q))
})

function detectMention() {
  const el = noteInput.value
  if (!el) return
  const match = el.value.slice(0, el.selectionStart ?? el.value.length).match(/(?:^|\s)@([^\s@]*)$/)
  query.value = match ? match[1]! : null
  activeIndex.value = 0
}

function pickMention(member: InboxMember) {
  const el = noteInput.value
  if (!el || !member.name) return
  const caret = el.selectionStart ?? props.noteDraft.length
  const before = props.noteDraft.slice(0, caret).replace(/@([^\s@]*)$/, `@${member.name} `)
  const nextValue = before + props.noteDraft.slice(caret)
  emit('update:noteDraft', nextValue)
  query.value = null
  void nextTick(() => {
    el.focus()
    el.setSelectionRange(before.length, before.length)
  })
}

function noteKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (suggestions.value.length) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      activeIndex.value = (activeIndex.value + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.value.length) % suggestions.value.length
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      pickMention(suggestions.value[activeIndex.value]!)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      query.value = null
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault()
    submitNote()
  }
}

function focusNoteEnd() {
  void nextTick(() => {
    const el = noteInput.value
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    detectMention()
  })
}

function insertAt(memberId?: string | null) {
  activeMode.value = 'note'
  const target = memberId ? props.members.find((m) => m.id === memberId) : null
  const prefix = props.noteDraft && !props.noteDraft.endsWith(' ') ? `${props.noteDraft} ` : props.noteDraft
  emit('update:noteDraft', `${prefix}${target?.name ? `@${target.name} ` : '@'}`)
  focusNoteEnd()
}

function extractMentionIds(text: string) {
  return mentionableMembers.value
    .filter((member) => member.name && text.includes(`@${member.name}`))
    .map((member) => member.id)
}

function submitNote() {
  const text = props.noteDraft.trim()
  if (!text || props.noteSending) return
  query.value = null
  emit('sendNote', extractMentionIds(text))
}

function replyKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submitReply()
}

function pickFiles(event: Event) {
  const input = event.target as HTMLInputElement
  emit('uploadFiles', Array.from(input.files || []))
  input.value = ''
}

function pasteImages(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith('image/'))
  if (files.length) {
    event.preventDefault()
    emit('uploadFiles', files)
  }
}

function focusReply() {
  void nextTick(() => { if (activeMode.value === 'reply') replyInput.value?.focus() })
}

function focusTakeoverButton() {
  takeoverButton.value?.$el.focus()
}

defineExpose({ focusReply, focusNoteEnd, insertAt, focusTakeoverButton })
</script>

<template>
  <div class="grid min-w-0 shrink-0 border-t border-border bg-card p-3 sm:p-4" data-inbox-composer>
    <!-- The tabs stay above both panels, which size the same grid row. -->
    <div class="col-start-1 row-start-1 mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
      <div class="flex shrink-0 items-center gap-1.5">
        <button
          v-if="replyAvailable"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-semibold transition-colors"
          :class="activeMode === 'reply' ? 'bg-secondary text-primary' : 'text-muted-foreground hover:bg-secondary/50'"
          :aria-pressed="activeMode === 'reply'"
          data-inbox-tab-reply
          @click="activeMode = 'reply'"
        >
          <Icon name="lucide:reply" size="14" />{{ t('inbox.replyToCustomer') }}
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 font-semibold transition-colors"
          :class="
            activeMode === 'note'
              ? 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100'
              : 'text-muted-foreground hover:bg-secondary/50'
          "
          :aria-pressed="activeMode === 'note'"
          data-inbox-tab-note
          @click="activeMode = 'note'"
        >
          <Icon name="lucide:lock-keyhole" size="13" />{{ t('inbox.internalNote') }}
        </button>
      </div>
      <span
        v-if="assignedToOther && !canReassign"
        class="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground"
      >
        <Icon name="lucide:lock" size="12" />{{ t('inbox.assignedNoteOnly', { name: assigneeName }) }}
      </span>
      <span
        v-else-if="conversation.status === 'snoozed'"
        class="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground"
      >
        <Icon name="lucide:clock" size="12" />
        {{
          snoozedTimeLabel
            ? t('inbox.snoozedUntilNoteOnly', { time: snoozedTimeLabel })
            : t('inbox.snoozedNoteOnly')
        }}
      </span>
    </div>

    <form
      :inert="activeMode !== 'note'"
      :class="activeMode !== 'note' && 'invisible opacity-0 pointer-events-none !transition-none [&_*]:!transition-none'"
      class="relative col-start-1 row-start-2 flex min-w-0 flex-col rounded-lg border border-amber-300 bg-amber-50 text-amber-950 transition-shadow has-[textarea:focus]:border-amber-400 has-[textarea:focus]:ring-[3px] has-[textarea:focus]:ring-amber-400/20 dark:bg-amber-950/60 dark:text-amber-100"
      data-inbox-note-form
      @submit.prevent="submitNote"
    >
      <ul
        v-if="suggestions.length"
        role="listbox"
        :aria-label="t('inbox.mentionSomeone')"
        class="absolute bottom-full left-3 z-20 mb-1.5 w-64 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
      >
        <li
          v-for="(member, index) in suggestions"
          :key="member.id"
          role="option"
          :aria-selected="index === activeIndex"
          class="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs"
          :class="index === activeIndex ? 'bg-secondary text-primary' : ''"
          @mousedown.prevent="pickMention(member)"
          @mouseenter="activeIndex = index"
        >
          <UserAvatar :author="{ ...member, isAnonymous: false }" :size="5" />
          <span class="min-w-0 flex-1 truncate font-semibold">{{ member.name }}</span>
        </li>
      </ul>
      <textarea
        :id="`note-${conversation.id}`"
        ref="noteInput"
        :value="noteDraft"
        rows="3"
        maxlength="4000"
        :disabled="noteSending"
        :placeholder="t('inbox.notePlaceholder')"
        :aria-label="t('inbox.onlyVisibleToTeam')"
        class="block min-h-16 w-full flex-auto resize-none bg-transparent px-3 py-2 text-sm leading-relaxed outline-none placeholder:text-amber-900/50 disabled:cursor-not-allowed disabled:opacity-50 dark:placeholder:text-amber-100/50"
        @input="emit('update:noteDraft', ($event.target as HTMLTextAreaElement).value); detectMention()"
        @click="detectMention"
        @keydown="noteKey"
        @blur="query = null"
      />
      <div class="flex items-center justify-between gap-2 px-2 pb-2">
        <div class="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 text-amber-900 hover:bg-amber-100 dark:text-amber-100 dark:hover:bg-amber-900"
            :title="t('inbox.mentionSomeone')"
            :aria-label="t('inbox.mentionSomeone')"
            @click="insertAt()"
          >
            <Icon name="lucide:at-sign" size="16" />
          </Button>
          <span class="flex min-w-0 items-center gap-1.5 px-1 text-[11px] text-amber-900/80 dark:text-amber-100/80">
            <Icon name="lucide:lock-keyhole" size="12" class="shrink-0" />
            <span class="truncate">{{ t('inbox.onlyVisibleToTeam') }} · {{ t('inbox.typeAtToMention') }}</span>
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <span class="hidden whitespace-nowrap text-[10px] text-amber-900/60 dark:text-amber-100/60 @min-[32rem]/thread:inline">Enter</span>
          <Button size="sm" type="submit" class="h-9 gap-1.5 text-xs" :disabled="!noteDraft.trim() || noteSending">
            <Icon v-if="noteSending" name="lucide:loader-2" size="14" class="animate-spin" />
            {{ t('inbox.addNote') }}
          </Button>
        </div>
      </div>
    </form>

    <form
      v-if="replyAvailable"
      :inert="activeMode !== 'reply'"
      :class="activeMode !== 'reply' && 'invisible opacity-0 pointer-events-none !transition-none [&_*]:!transition-none'"
      class="col-start-1 row-start-2 flex min-w-0 flex-col"
      @submit.prevent="submitReply"
    >
      <div class="flex min-w-0 flex-auto flex-col overflow-hidden rounded-lg border border-border bg-card transition-shadow has-[textarea:focus]:border-primary has-[textarea:focus]:ring-[3px] has-[textarea:focus]:ring-primary/15">
        <div
          v-if="showTranslateNudge"
          data-testid="inbox-translate-nudge"
          class="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground sm:px-4"
        >
          <Icon name="lucide:languages" size="14" class="shrink-0 text-primary" />
          <p class="min-w-0 flex-1 leading-snug">
            <span>{{ nudgeCustomerText }}</span>{{ /[，。]$/.test(nudgeCustomerText) ? '' : ' ' }}<a
              href="#"
              data-testid="inbox-translate-nudge-enable"
              data-fdl-action="inbox_auto_translate_replies_toggle"
              data-fdl-source="nudge"
              class="font-medium text-primary underline-offset-2 hover:underline"
              @mousedown.prevent
              @click.prevent="enableCustomerLanguageTranslation"
            >{{ t('multilingual.inbox.nudgeEnableAuto') }}</a>
          </p>
          <button
            type="button"
            data-testid="inbox-translate-nudge-dismiss"
            class="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            :title="t('multilingual.inbox.nudgeDismiss')"
            :aria-label="t('multilingual.inbox.nudgeDismiss')"
            @mousedown.prevent
            @click="dismissTranslateNudge"
          >
            <Icon name="lucide:x" size="12" />
          </button>
        </div>
        <p v-if="isAiHandling" id="inbox-reply-unavailable" class="px-3 pt-2 text-xs text-muted-foreground">
          {{ t('inbox.aiReplyUnavailable') }}
        </p>
        <p v-else-if="assignedToOther" id="inbox-reply-unavailable" class="px-3 pt-2 text-xs text-muted-foreground">
          {{ t('inbox.assignedTakeoverHint', { name: assigneeName }) }}
        </p>
        <!-- Fixed-height editor body keeps composer height stable across variant/loading bars and tab switches -->
        <div class="flex h-[7.5rem] min-h-0 flex-col">
          <!-- Loading bar while AI rewrite is in progress -->
          <div
            v-if="rewritingAction && canTypeReply"
            data-testid="inbox-ai-loading-bar"
            class="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/35 py-1 pl-3 pr-2 text-[11px]"
          >
            <span class="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <Icon name="lucide:loader-2" size="13" class="shrink-0 animate-spin text-primary" />
              <span class="truncate">{{ t(`inbox.aiAssist.loading.${rewritingAction}`) }}</span>
            </span>
            <button
              type="button"
              data-testid="inbox-ai-cancel"
              class="shrink-0 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
              @mousedown.prevent
              @click="cancelDraftRewrite"
            >
              {{ t('inbox.cancel') }}
            </button>
          </div>
          <!-- Variant header: shown after a tool rewrote the draft (translation or AI rewrite) -->
          <div
            v-else-if="draftVariant && canTypeReply"
            data-testid="inbox-variant-bar"
            class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/70 bg-muted/35 py-1 pl-3 pr-1.5 text-[11px]"
          >
            <span class="inline-flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
              <Icon :name="draftVariant.icon" size="13" class="shrink-0 text-primary" />
              <span class="truncate">{{ draftVariant.caption }}</span>
            </span>
            <div class="flex shrink-0 items-center gap-0.5">
              <div data-testid="inbox-view-switcher" class="inline-flex items-center rounded-md bg-background/70 p-0.5">
                <button
                  type="button"
                  data-testid="inbox-view-original"
                  class="rounded px-2 py-0.5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50"
                  :class="activeView === 'original' ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
                  @mousedown.prevent
                  @click="activeView = 'original'"
                >
                  {{ t('multilingual.inbox.tabOriginal') }}
                </button>
                <button
                  type="button"
                  data-testid="inbox-view-result"
                  class="max-w-[140px] truncate rounded px-2 py-0.5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50"
                  :class="activeView === 'result' ? 'bg-card text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground'"
                  @mousedown.prevent
                  @click="activeView = 'result'"
                >
                  {{ draftVariant.label }}
                </button>
              </div>
              <button
                type="button"
                data-testid="inbox-view-retry"
                class="grid size-6 place-items-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-45"
                :class="draftVariant.stale ? 'text-primary hover:bg-primary/10' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'"
                :disabled="translatingDraft || rewritingDraft || sending"
                :title="draftVariant.toolId === 'ai-rewrite' ? t('inbox.aiAssist.regenerate') : t('multilingual.inbox.retryTranslate')"
                :aria-label="draftVariant.toolId === 'ai-rewrite' ? t('inbox.aiAssist.regenerate') : t('multilingual.inbox.retryTranslate')"
                @mousedown.prevent
                @click="rerunVariant"
              >
                <Icon name="lucide:rotate-cw" size="12" :class="translatingDraft || rewritingDraft ? 'animate-spin' : ''" />
              </button>
              <button
                type="button"
                data-testid="inbox-view-discard"
                class="grid size-6 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                :title="draftVariant.toolId === 'ai-rewrite' ? t('inbox.aiAssist.discard') : t('multilingual.inbox.discardTranslation')"
                :aria-label="draftVariant.toolId === 'ai-rewrite' ? t('inbox.aiAssist.discard') : t('multilingual.inbox.discardTranslation')"
                @mousedown.prevent
                @click="discardVariant($event)"
              >
                <Icon name="lucide:x" size="12" />
              </button>
            </div>
          </div>
          <div class="relative flex min-h-0 flex-1 flex-col">
            <textarea
              ref="replyInput"
              :value="displayedReplyText"
              :disabled="!canTypeReply || sending || rewritingDraft"
              :placeholder="replyPlaceholder"
              :aria-label="t('inbox.replyPlaceholder')"
              :aria-describedby="!canTypeReply ? 'inbox-reply-unavailable' : undefined"
              maxlength="4000"
              class="block min-h-0 w-full flex-1 resize-none overflow-y-auto bg-transparent px-3 py-2 text-sm leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-50"
              @beforeinput="beforeReplyInput"
              @input="handleReplyInput(($event.target as HTMLTextAreaElement).value)"
              @keydown.enter.exact="replyKey"
              @paste="pasteImages"
            />
            <div
              v-if="!canTypeReply && !busy && !takeoverPending"
              class="absolute inset-0 cursor-default"
              aria-hidden="true"
              data-inbox-reply-locked
              @click="emit('pointTakeover')"
            />
          </div>
        </div>
        <div v-if="images.length || uploading" class="flex gap-2 overflow-x-auto px-3 pb-2">
          <div
            v-for="(image, index) in images"
            :key="image.key"
            class="relative size-14 shrink-0 overflow-hidden rounded-md border border-border [&_img]:size-14 [&_img]:object-cover"
          >
            <WidgetEmbedImage :storage-key="image.key" />
            <Button
              type="button"
              variant="secondary"
              size="icon"
              class="absolute right-0 top-0 size-5"
              :disabled="!canTypeReply || sending"
              :title="t('inbox.removeImage')"
              :aria-label="t('inbox.removeImage')"
              @click="emit('removeImage', index)"
            >
              <Icon name="lucide:x" size="12" />
            </Button>
          </div>
          <div v-if="uploading" class="grid size-14 shrink-0 place-items-center rounded-md border border-border">
            <Icon name="lucide:loader-2" size="16" class="animate-spin text-muted-foreground" />
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2 px-2 pb-2">
          <div v-if="canTypeReply" class="flex items-center gap-1">
            <input
              ref="fileInput"
              type="file"
              accept="image/*"
              multiple
              class="hidden"
              :disabled="sending || uploading"
              @change="pickFiles"
            >
            <template v-for="tool in composerTools" :key="tool.id">
              <DropdownMenu
                v-if="tool.menu && tool.dropdown"
                :open="openToolMenu === tool.id"
                @update:open="(open: boolean) => (openToolMenu = open ? tool.id : null)"
              >
                <DropdownMenuTrigger as-child>
                  <ComposerToolButton
                    :data-testid="`inbox-tool-${tool.id}`"
                    :text="tool.label"
                    :icon="tool.icon"
                    :label="tool.label"
                    :active="tool.active"
                    :loading="tool.loading"
                    :disabled="tool.disabled"
                  />
                </DropdownMenuTrigger>
                <component :is="tool.menu" v-bind="tool.menuProps" />
              </DropdownMenu>
              <div v-else-if="tool.menu" class="inline-flex items-center rounded-md hover:bg-secondary/60">
                <ComposerToolButton
                  :data-testid="`inbox-tool-${tool.id}`"
                  :text="tool.label"
                  :icon="tool.icon"
                  :label="targetLabel"
                  :active="tool.active"
                  :loading="tool.loading"
                  :disabled="tool.disabled || !displayedReplyText.trim()"
                  data-fdl-action="inbox_reply_translate"
                  data-fdl-source="toolbar"
                  @mousedown.prevent
                  @click="tool.run?.()"
                />
                <DropdownMenu
                  :open="openToolMenu === tool.id"
                  @update:open="(open: boolean) => (openToolMenu = open ? tool.id : null)"
                >
                  <DropdownMenuTrigger as-child>
                    <button
                      type="button"
                      data-testid="inbox-translate-target"
                      class="relative inline-flex h-8 items-center gap-0.5 rounded-r-md border-l border-border px-1 text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      :aria-label="targetLabel"
                      :title="targetLabel"
                      :disabled="tool.disabled || tool.loading"
                    >
                      {{ formatLanguageShortBadge(targetTranslateLocale) }}
                      <Icon name="lucide:chevron-down" size="12" />
                      <span v-if="tool.indicator" class="absolute right-0 top-0 size-1.5 rounded-full bg-primary" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <component :is="tool.menu" v-bind="tool.menuProps" />
                </DropdownMenu>
              </div>
              <ComposerToolButton
                v-else
                :data-testid="`inbox-tool-${tool.id}`"
                :icon="tool.icon"
                :label="tool.label"
                :active="tool.active"
                :loading="tool.loading"
                :disabled="tool.disabled"
                @mousedown.prevent
                @click="tool.run?.()"
              />
            </template>

          </div>
          <div class="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <span v-if="canTypeReply" class="hidden whitespace-nowrap text-[10px] text-muted-foreground @min-[32rem]/thread:inline">Enter</span>
            <div
              class="inline-flex max-w-full items-stretch rounded-md"
              :class="[
                canTypeReply && (sending || uploading || rewritingDraft || !sendable) ? 'opacity-50' : '',
                takeoverPulse && 'inbox-takeover-pulse',
              ]"
              data-inbox-send
              @animationend.self="emit('pulseEnd')"
            >
              <Button
                v-if="isAiHandling"
                ref="takeoverButton"
                type="button"
                variant="default"
                size="sm"
                class="h-9 min-w-0 flex-1 gap-1.5 text-xs"
                :disabled="busy || takeoverPending"
                :aria-busy="activeAction === 'takeover' || takeoverPending"
                @click="emit('takeover')"
              >
                <Icon
                  :name="activeAction === 'takeover' || takeoverPending ? 'lucide:loader-2' : 'lucide:message-square-reply'"
                  size="14"
                  :class="activeAction === 'takeover' || takeoverPending ? 'animate-spin' : ''"
                />
                {{ t(takeoverPending ? 'inbox.takeoverWaiting' : 'inbox.takeover') }}
              </Button>
              <Button
                v-else-if="assignedToOther"
                ref="takeoverButton"
                type="button"
                variant="default"
                size="sm"
                class="h-9 gap-1.5 text-xs"
                :disabled="busy"
                data-inbox-takeover-assignee
                @click="emit('takeoverAssignee')"
              >
                <Icon
                  :name="activeAction === 'takeover_assignee' ? 'lucide:loader-2' : 'lucide:user-round-check'"
                  size="14"
                  :class="activeAction === 'takeover_assignee' ? 'animate-spin' : ''"
                />
                {{ t('inbox.takeOverFrom', { name: assigneeName }) }}
              </Button>
              <template v-else>
                <Button
                  type="submit"
                  variant="default"
                  size="sm"
                  class="h-9 min-w-0 flex-1 gap-1.5 rounded-r-none text-xs disabled:opacity-100"
                  :disabled="!canTypeReply || sending || uploading || rewritingDraft || !sendable"
                >
                  <Icon :name="sending ? 'lucide:loader-2' : 'lucide:send'" size="14" :class="sending ? 'animate-spin' : ''" />
                  {{ t(deliveryMode === 'immediate' ? 'inbox.deliveryImmediate' : 'inbox.deliveryAuto') }}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger as-child>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      class="h-9 w-8 rounded-l-none border-l border-primary-foreground/25 px-0 disabled:opacity-100"
                      :disabled="!canTypeReply || sending || uploading || rewritingDraft"
                      :title="t('inbox.deliveryMode')"
                      :aria-label="t('inbox.deliveryMode')"
                    >
                      <Icon name="lucide:chevron-down" size="14" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="end" class="w-56 max-w-[calc(100vw-2rem)]">
                    <FilterOptionItem
                      :selected="deliveryMode === 'auto'"
                      :description="t('inbox.deliveryAutoDescription')"
                      :text-value="t('inbox.deliveryAuto')"
                      class="py-2.5"
                      @select="emit('update:deliveryMode', 'auto')"
                    >
                      {{ t('inbox.deliveryAuto') }}
                    </FilterOptionItem>
                    <FilterOptionItem
                      :selected="deliveryMode === 'immediate'"
                      :description="t('inbox.deliveryImmediateDescription')"
                      :text-value="t('inbox.deliveryImmediate')"
                      class="py-2.5"
                      @select="emit('update:deliveryMode', 'immediate')"
                    >
                      {{ t('inbox.deliveryImmediate') }}
                    </FilterOptionItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </template>
            </div>
          </div>
        </div>
      </div>
    </form>
  </div>
</template>

<style scoped>
.inbox-takeover-pulse { animation: inbox-takeover-pulse 1.2s ease-in-out; }
@keyframes inbox-takeover-pulse {
  0%, 100% { box-shadow: 0 0 0 0 var(--card), 0 0 0 0 color-mix(in oklab, var(--primary) 0%, transparent); }
  20%, 45% { box-shadow: 0 0 0 2px var(--card), 0 0 0 5px color-mix(in oklab, var(--primary) 55%, transparent); }
}
@media (prefers-reduced-motion: reduce) {
  .inbox-takeover-pulse { animation-duration: 0.01s; }
}
</style>
