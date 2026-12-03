<script setup lang="ts">
import type { InboxConversation, InboxMember } from '#layers/feedlog/shared/inbox/types'

const props = defineProps<{
  conversation: InboxConversation
  members: InboxMember[]
  currentUserId: string
  canReassign: boolean
  snoozeChoices: readonly string[]
  timeLabel: string
  datetime: string
  unread: boolean
}>()

const emit = defineEmits<{
  assign: [targetUserId: string | null]
  takeover: []
  snooze: [choice: string]
  resume: []
  priority: [value: 'normal' | 'high']
  close: []
  mention: [memberId: string | null]
  handoff: []
}>()

const { t } = useI18n()
const open = ref(false)

const status = computed(() => props.conversation.status)
const assignee = computed(() => props.conversation.assignee)
const mine = computed(() => assignee.value?.id === props.currentUserId)
const manageable = computed(
  () => status.value !== 'closed' && (props.canReassign || !assignee.value || mine.value),
)
const teammates = computed(() => props.members.filter((member) => member.id !== props.currentUserId))
const active = computed(() => ['open', 'pending'].includes(status.value))
const canOpenAssignSub = computed(() => props.canReassign && (active.value || status.value === 'snoozed'))

const keepComposerFocus = ref(false)
function mentionInRow(memberId: string | null) {
  keepComposerFocus.value = true
  emit('mention', memberId)
}
function handOffInRow() {
  keepComposerFocus.value = true
  emit('handoff')
}
function onCloseAutoFocus(event: Event) {
  if (!keepComposerFocus.value) return
  event.preventDefault()
  keepComposerFocus.value = false
}

function openMenu() {
  open.value = true
}
defineExpose({ openMenu })
</script>

<template>
  <div class="flex h-5 shrink-0 items-center gap-0.5" @click.stop>
    <div
      class="hidden items-center gap-0.5 group-hover:flex group-focus-within:flex"
      :class="open && '!flex'"
    >
      <button
        v-if="manageable && status !== 'closed'"
        type="button"
        class="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :title="t('inbox.close')"
        :aria-label="t('inbox.close')"
        @click.stop="emit('close')"
      >
        <Icon name="lucide:check-check" size="14" />
      </button>
      <DropdownMenu v-model:open="open">
        <DropdownMenuTrigger as-child>
          <button
            type="button"
            class="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :class="open && 'bg-secondary text-foreground'"
            :aria-label="t('inbox.moreActions')"
            :title="t('inbox.moreActions')"
            @click.stop
          >
            <Icon name="lucide:ellipsis" size="14" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-56" @close-auto-focus="onCloseAutoFocus">
          <DropdownMenuItem
            v-if="status === 'ai_handling'"
            class="gap-2 text-xs font-medium text-primary focus:text-primary"
            @select="emit('takeover')"
          >
            <Icon name="lucide:message-square-reply" size="14" />{{ t('inbox.takeOverAndAssign') }}
          </DropdownMenuItem>

          <DropdownMenuSub v-else-if="canOpenAssignSub">
            <DropdownMenuSubTrigger class="gap-2 text-xs">
              <Icon name="lucide:user-round" size="14" />
              {{ status === 'snoozed' ? t('inbox.reassignTo') : t('inbox.assignTo') }}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent class="w-52">
              <DropdownMenuItem v-if="!mine" class="gap-2 text-xs" @select="emit('assign', currentUserId)">
                <Icon name="lucide:user-round-check" size="14" />{{ t('inbox.assignToMe') }}
              </DropdownMenuItem>
              <DropdownMenuItem v-else-if="status !== 'snoozed'" class="gap-2 text-xs" @select="emit('assign', null)">
                <Icon name="lucide:user-round-x" size="14" />{{ t('inbox.unassignMe') }}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                v-for="member in teammates"
                :key="member.id"
                class="gap-2 text-xs"
                @select="emit('assign', member.id)"
              >
                <UserAvatar :author="{ ...member, isAnonymous: false }" :size="5" />
                <span class="min-w-0 flex-1 truncate">{{ member.name || t('widget.messageStaff') }}</span>
                <Icon v-if="assignee?.id === member.id" name="lucide:check" size="13" class="text-primary" />
              </DropdownMenuItem>
              <DropdownMenuItem
                v-if="status !== 'snoozed' && assignee && !mine"
                class="gap-2 text-xs"
                @select="emit('assign', null)"
              >
                <Icon name="lucide:user-round-minus" size="14" />{{ t('inbox.unassign') }}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <template v-else-if="active && !canReassign">
            <DropdownMenuItem v-if="!assignee" class="gap-2 text-xs" @select="emit('assign', currentUserId)">
              <Icon name="lucide:user-round-check" size="14" />{{ t('inbox.assignToMe') }}
            </DropdownMenuItem>
            <template v-else-if="mine">
              <DropdownMenuItem class="gap-2 text-xs" @select="emit('assign', null)">
                <Icon name="lucide:user-round-x" size="14" />{{ t('inbox.unassignMe') }}
              </DropdownMenuItem>
              <DropdownMenuItem class="gap-2 text-xs" @select="handOffInRow">
                <Icon name="lucide:at-sign" size="14" />{{ t('inbox.unassignAndMentionShort') }}
              </DropdownMenuItem>
            </template>
            <DropdownMenuItem v-else class="gap-2 text-xs" @select="mentionInRow(assignee.id)">
              <Icon name="lucide:at-sign" size="14" />
              {{ t('inbox.mentionPersonShort', { name: assignee.name || t('widget.messageStaff') }) }}
            </DropdownMenuItem>
          </template>

          <DropdownMenuSub v-if="manageable && active">
            <DropdownMenuSubTrigger class="gap-2 text-xs">
              <Icon name="lucide:clock" size="14" />{{ t('inbox.snooze') }}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent class="w-48">
              <DropdownMenuItem
                v-for="choice in snoozeChoices"
                :key="choice"
                class="text-xs"
                @select="emit('snooze', choice)"
              >
                {{ t(`inbox.snoozeOptions.${choice}`) }}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            v-else-if="manageable && status === 'snoozed'"
            class="gap-2 text-xs"
            @select="emit('resume')"
          >
            <Icon name="lucide:play" size="14" />{{ t('inbox.resume') }}
          </DropdownMenuItem>

          <template v-if="manageable && status !== 'closed'">
            <DropdownMenuSeparator />
            <DropdownMenuItem
              class="gap-2 text-xs"
              @select="emit('priority', conversation.priority === 'high' ? 'normal' : 'high')"
            >
              <Icon name="lucide:flag" size="14" />
              {{ conversation.priority === 'high' ? t('inbox.setNormalPriority') : t('inbox.markHighPriority') }}
            </DropdownMenuItem>
            <DropdownMenuItem class="gap-2 text-xs" @select="emit('close')">
              <Icon name="lucide:check-check" size="14" />{{ t('inbox.close') }}
            </DropdownMenuItem>
          </template>

          <DropdownMenuItem v-else-if="status === 'closed'" disabled class="gap-2 text-xs text-muted-foreground">
            <Icon name="lucide:lock" size="13" />{{ t('inbox.closedMenuLabel') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-else-if="!manageable && status === 'snoozed'"
            class="gap-2 text-xs"
            @select="mentionInRow(assignee?.id ?? null)"
          >
            <Icon name="lucide:at-sign" size="14" />
            {{ t('inbox.mentionPersonShort', { name: assignee?.name || t('widget.messageStaff') }) }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    <time class="pl-0.5 text-[10px] text-muted-foreground" :datetime="datetime">{{ timeLabel }}</time>
    <span v-if="unread" class="ml-1 inline-flex size-2 shrink-0" data-inbox-unread-slot>
      <span class="size-2 rounded-full bg-primary" role="img" :aria-label="t('inbox.unread')" data-inbox-unread />
    </span>
  </div>
</template>
