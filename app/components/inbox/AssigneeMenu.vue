<script setup lang="ts">
import type { InboxConversation, InboxMember } from '#layers/feedlog/shared/inbox/types'

const props = defineProps<{
  conversation: InboxConversation
  members: InboxMember[]
  currentUserId: string
  canReassign: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  assign: [targetUserId: string | null]
  takeover: []
  resume: []
  mention: [memberId: string | null]
  handoff: []
}>()

const { t } = useI18n()

const assignee = computed(() => props.conversation.assignee)
const mine = computed(() => assignee.value?.id === props.currentUserId)
const teammates = computed(() => props.members.filter((member) => member.id !== props.currentUserId))
const status = computed(() => props.conversation.status)
const aiHandling = computed(() => status.value === 'ai_handling')
const closed = computed(() => status.value === 'closed')
const snoozed = computed(() => status.value === 'snoozed')
const locked = computed(() => aiHandling.value || closed.value)

function canAssignTarget(target: string | null) {
  const currentId = assignee.value?.id ?? null
  if (currentId === target) return true
  if (aiHandling.value || closed.value) return false
  if (snoozed.value) return props.canReassign && target !== null
  if (props.canReassign) return true
  return (target === props.currentUserId && !currentId) || (target === null && currentId === props.currentUserId)
}

const claimBlocked = computed(() => !mine.value && !canAssignTarget(props.currentUserId))

const keepComposerFocus = ref(false)
function triggerHandOff() {
  keepComposerFocus.value = true
  emit('handoff')
}
function triggerMention(memberId: string | null) {
  keepComposerFocus.value = true
  emit('mention', memberId)
}
function onCloseAutoFocus(event: Event) {
  if (!keepComposerFocus.value) return
  event.preventDefault()
  keepComposerFocus.value = false
}

const displayName = computed(() =>
  aiHandling.value
    ? t('inbox.aiAgent')
    : assignee.value
      ? mine.value
        ? t('inbox.you')
        : assignee.value.name || t('widget.messageStaff')
      : t('inbox.unassigned'),
)

const triggerClass =
  'grid h-8 w-full min-w-0 grid-cols-[auto_1fr_auto] items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-left text-xs font-bold transition-colors hover:bg-background/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50'
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        :disabled="busy"
        :class="[triggerClass, closed && 'opacity-70']"
        :aria-label="`${t('inbox.assignee')}: ${displayName}`"
        :title="`${t('inbox.assignee')}: ${displayName}`"
        data-inbox-assignee-trigger
      >
        <span
          v-if="aiHandling"
          class="grid size-5 shrink-0 place-items-center rounded-full bg-primary/10 text-primary"
        >
          <Icon name="lucide:bot" size="12" />
        </span>
        <UserAvatar v-else-if="assignee" :author="{ ...assignee, isAnonymous: false }" :size="5" />
        <span
          v-else
          class="grid size-5 shrink-0 place-items-center rounded-full border border-dashed border-muted-foreground/60 text-muted-foreground"
        >
          <Icon name="lucide:user-round" size="11" />
        </span>
        <span class="min-w-0 truncate" :class="assignee || aiHandling ? '' : 'font-medium text-muted-foreground'">
          {{ displayName }}
        </span>
        <Icon :name="closed ? 'lucide:lock' : 'lucide:chevron-down'" size="14" class="shrink-0 text-muted-foreground" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-64" @close-auto-focus="onCloseAutoFocus">
      <template v-if="aiHandling">
        <DropdownMenuLabel class="text-xs">{{ t('inbox.aiHandledTitle') }}</DropdownMenuLabel>
        <p class="px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
          {{ t('inbox.aiHandledHint') }}
        </p>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          class="gap-2 text-xs font-semibold text-primary focus:text-primary"
          @select="emit('takeover')"
        >
          <Icon name="lucide:message-square-reply" size="14" />{{ t('inbox.takeOverAndAssign') }}
        </DropdownMenuItem>
      </template>

      <template v-else-if="closed">
        <DropdownMenuLabel class="text-xs">{{ t('inbox.closedTitle') }}</DropdownMenuLabel>
        <p class="px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
          {{ t('inbox.closedHint') }}
        </p>
      </template>

      <template v-else>
        <DropdownMenuLabel class="text-xs">
          {{ snoozed ? t('inbox.reassignSnoozed') : t('inbox.assignConversation') }}
        </DropdownMenuLabel>
        <DropdownMenuItem
          v-if="!mine"
          :disabled="claimBlocked"
          class="gap-2 text-xs"
          @select="emit('assign', currentUserId)"
        >
          <Icon name="lucide:user-round-check" size="14" />{{ t('inbox.assignToMe') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-else-if="!snoozed"
          class="gap-2 text-xs"
          @select="emit('assign', null)"
        >
          <Icon name="lucide:user-round-x" size="14" />{{ t('inbox.unassignMe') }}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel class="text-[11px] font-medium text-muted-foreground">
          {{ t('inbox.teammates') }}
        </DropdownMenuLabel>
        <DropdownMenuItem
          v-for="member in teammates"
          :key="member.id"
          :disabled="!canAssignTarget(member.id)"
          class="gap-2 text-xs"
          @select="emit('assign', member.id)"
        >
          <UserAvatar :author="{ ...member, isAnonymous: false }" :size="5" />
          <span class="min-w-0 flex-1 truncate">{{ member.name || t('widget.messageStaff') }}</span>
          <span class="text-[10px] text-muted-foreground">{{ t(`inbox.roles.${member.role}`) }}</span>
          <Icon v-if="assignee?.id === member.id" name="lucide:check" size="14" class="text-primary" />
          <Icon v-else-if="!canReassign" name="lucide:lock" size="12" class="text-muted-foreground" />
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="canReassign && !snoozed && assignee && !mine"
          class="gap-2 text-xs"
          @select="emit('assign', null)"
        >
          <Icon name="lucide:user-round-minus" size="14" />{{ t('inbox.unassign') }}
        </DropdownMenuItem>
        <template v-if="snoozed && canReassign">
          <DropdownMenuSeparator />
          <p class="px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {{ t('inbox.snoozedReassignHint') }}
          </p>
        </template>
        <template v-if="!canReassign">
          <DropdownMenuSeparator />
          <p class="px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
            <template v-if="snoozed">{{ t('inbox.contributorSnoozedHint') }}</template>
            <template v-else-if="claimBlocked">
              {{ t('inbox.contributorAssignedHint', { name: assignee?.name || t('widget.messageStaff') }) }}
            </template>
            <template v-else-if="mine">{{ t('inbox.contributorMineHint') }}</template>
            <template v-else>{{ t('inbox.contributorOnlyHint') }}</template>
          </p>
          <DropdownMenuItem
            v-if="snoozed && (mine || !assignee)"
            class="gap-2 text-xs font-semibold text-primary focus:text-primary"
            @select="emit('resume')"
          >
            <Icon name="lucide:play" size="14" />{{ t('inbox.resumeConversation') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-else-if="mine && !locked"
            class="gap-2 text-xs font-semibold text-primary focus:text-primary"
            @select="triggerHandOff"
          >
            <Icon name="lucide:at-sign" size="14" />{{ t('inbox.unassignAndMention') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-else
            class="gap-2 text-xs font-semibold text-primary focus:text-primary"
            @select="triggerMention(claimBlocked ? (assignee?.id ?? null) : null)"
          >
            <Icon name="lucide:at-sign" size="14" />
            {{
              claimBlocked
                ? t('inbox.mentionPerson', { name: assignee?.name || t('widget.messageStaff') })
                : t('inbox.mentionTeammate')
            }}
          </DropdownMenuItem>
        </template>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
