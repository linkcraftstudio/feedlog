<script setup lang="ts">
import type { InboxConversation, InboxMember } from '#layers/feedlog/shared/inbox/types'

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
}>()

const emit = defineEmits<{
  'update:replyDraft': [value: string]
  'update:noteDraft': [value: string]
  'update:mode': [value: 'reply' | 'note']
  'update:deliveryMode': [value: 'auto' | 'immediate']
  sendReply: []
  sendNote: [mentionUserIds: string[]]
  takeover: []
  takeoverAssignee: []
  uploadFiles: [files: File[]]
  removeImage: [index: number]
  pointTakeover: []
  pulseEnd: []
}>()

const { t } = useI18n()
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
const sendable = computed(() => !!props.replyDraft.trim() || props.images.length > 0)

const activeMode = computed<'reply' | 'note'>({
  get: () => (replyAvailable.value ? props.mode : 'note'),
  set: (value) => {
    if (value === 'reply' && !replyAvailable.value) return
    emit('update:mode', value)
  },
})

const assigneeName = computed(() => props.conversation.assignee?.name || t('widget.messageStaff'))

// @mention autocomplete for internal notes
const query = ref<string | null>(null)
const activeIndex = ref(0)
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
  if (sendable.value && !props.uploading && canTypeReply.value && !props.sending) emit('sendReply')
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
  void nextTick(() => replyInput.value?.focus())
}

function focusTakeoverButton() {
  takeoverButton.value?.$el.focus()
}

defineExpose({ focusReply, focusNoteEnd, insertAt, focusTakeoverButton })
</script>

<template>
  <div class="shrink-0 border-t border-border bg-card p-3 sm:p-4" data-inbox-composer>
    <div class="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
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
      v-if="activeMode === 'note'"
      class="relative rounded-lg border border-amber-300 bg-amber-50 text-amber-950 transition-shadow has-[textarea:focus]:border-amber-400 has-[textarea:focus]:ring-[3px] has-[textarea:focus]:ring-amber-400/20 dark:bg-amber-950/60 dark:text-amber-100"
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
        class="block max-h-32 min-h-16 w-full resize-none bg-transparent px-3 py-2 text-sm leading-relaxed outline-none placeholder:text-amber-900/50 disabled:cursor-not-allowed disabled:opacity-50 dark:placeholder:text-amber-100/50"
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
          <span class="hidden whitespace-nowrap text-[10px] text-amber-900/60 dark:text-amber-100/60 lg:inline">Enter</span>
          <Button size="sm" type="submit" class="h-9 gap-1.5 text-xs" :disabled="!noteDraft.trim() || noteSending">
            <Icon v-if="noteSending" name="lucide:loader-2" size="14" class="animate-spin" />
            {{ t('inbox.addNote') }}
          </Button>
        </div>
      </div>
    </form>

    <form v-else @submit.prevent="canTypeReply && sendable && !uploading && !sending && emit('sendReply')">
      <div class="overflow-hidden rounded-lg border border-border bg-card transition-shadow has-[textarea:focus]:border-primary has-[textarea:focus]:ring-[3px] has-[textarea:focus]:ring-primary/15">
        <p v-if="isAiHandling" id="inbox-reply-unavailable" class="px-3 pt-2 text-xs text-muted-foreground">
          {{ t('inbox.aiReplyUnavailable') }}
        </p>
        <p v-else-if="assignedToOther" id="inbox-reply-unavailable" class="px-3 pt-2 text-xs text-muted-foreground">
          {{ t('inbox.assignedTakeoverHint', { name: assigneeName }) }}
        </p>
        <div class="relative">
          <textarea
            ref="replyInput"
            :value="replyDraft"
            :disabled="!canTypeReply || sending"
            :placeholder="t('inbox.replyPlaceholder')"
            :aria-label="t('inbox.replyPlaceholder')"
            :aria-describedby="!canTypeReply ? 'inbox-reply-unavailable' : undefined"
            maxlength="4000"
            rows="3"
            class="block max-h-32 min-h-16 w-full resize-none bg-transparent px-3 py-2 text-sm leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-50"
            @input="emit('update:replyDraft', ($event.target as HTMLTextAreaElement).value)"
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
          <div v-if="canTypeReply" class="flex min-w-0 items-center gap-2">
            <input
              ref="fileInput"
              type="file"
              accept="image/*"
              multiple
              class="hidden"
              :disabled="sending || uploading"
              @change="pickFiles"
            >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-8 shrink-0 text-muted-foreground hover:bg-secondary/50 hover:text-foreground dark:hover:bg-secondary/50"
              :disabled="sending || uploading"
              :title="t('widget.attachImage')"
              :aria-label="t('widget.attachImage')"
              @click="fileInput?.click()"
            >
              <Icon name="lucide:image" size="16" />
            </Button>
            <span
              v-if="!conversation.assignee"
              class="flex min-w-0 items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
            >
              <Icon name="lucide:user-round-check" size="13" class="shrink-0" />
              <span>{{ t('inbox.sendingAssignsToYou') }}</span>
            </span>
          </div>
          <div class="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <span v-if="canTypeReply" class="hidden whitespace-nowrap text-[10px] text-muted-foreground lg:inline">Enter</span>
            <div
              class="inline-flex max-w-full items-stretch rounded-md"
              :class="[
                !assignedToOther ? 'w-56' : '',
                canTypeReply && (sending || uploading || !sendable) ? 'opacity-50' : '',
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
                  :disabled="!canTypeReply || sending || uploading || !sendable"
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
                      :disabled="!canTypeReply || sending || uploading"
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
