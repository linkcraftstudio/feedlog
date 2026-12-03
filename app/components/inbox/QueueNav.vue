<script setup lang="ts">
import type { InboxQueue } from '#layers/feedlog/shared/inbox/types'

const props = defineProps<{
  queue: InboxQueue
  mineOpenCount: number
  unassignedOpenCount: number
  unreadMentionCount: number
}>()
const emit = defineEmits<{ select: [queue: InboxQueue] }>()
const { t } = useI18n()

const items = computed<{ id: InboxQueue; label: string; icon: string; count: number }[]>(() => [
  { id: 'mine', label: t('inbox.queues.mine'), icon: 'lucide:user-round', count: props.mineOpenCount },
  { id: 'mentions', label: t('inbox.queues.mentions'), icon: 'lucide:at-sign', count: props.unreadMentionCount },
  { id: 'unassigned', label: t('inbox.queues.unassigned'), icon: 'lucide:inbox', count: props.unassignedOpenCount },
  { id: 'all', label: t('inbox.queues.all'), icon: 'lucide:layers', count: 0 },
])

// Matches app/layouts/dashboard.vue (.dashboard-secondary) so Inbox's secondary
// navigation behaves identically to AI Agent and Settings across viewports.
const itemClass =
  'flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-left text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-full'
</script>

<template>
  <aside
    :aria-label="t('inbox.title')"
    class="flex shrink-0 flex-col border-b border-border bg-card md:w-52 md:border-r md:border-b-0 xl:w-60"
    data-inbox-queues
  >
    <header class="hidden h-16 shrink-0 items-center border-b border-border px-5 md:flex">
      <h2 class="font-heading text-lg font-bold">{{ t('inbox.title') }}</h2>
    </header>
    <nav
      :aria-label="t('inbox.title')"
      class="scrollbar-subtle flex items-center gap-1 overflow-x-auto px-3 py-2 md:block md:space-y-1 md:overflow-y-auto md:px-3 md:py-4"
    >
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        :class="[
          itemClass,
          queue === item.id
            ? 'bg-secondary font-bold text-primary'
            : 'text-muted-foreground hover:bg-background hover:text-foreground',
        ]"
        :aria-current="queue === item.id ? 'page' : undefined"
        :data-inbox-queue="item.id"
        @click="emit('select', item.id)"
      >
        <Icon :name="item.icon" size="18" class="shrink-0" />
        <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
        <span
          v-if="item.id !== 'all' && item.count > 0"
          class="ml-1 inline-flex shrink-0 items-center justify-end gap-1.5 text-right text-xs tabular-nums md:ml-auto"
          :class="item.id === 'mentions' ? 'font-bold text-primary' : 'font-normal text-muted-foreground'"
          :title="
            item.id === 'mentions'
              ? t('inbox.unreadMentionsCount', { count: item.count })
              : t('inbox.openCount', { count: item.count })
          "
        >
          <span v-if="item.id === 'mentions'" class="size-1.5 rounded-full bg-primary" aria-hidden="true" />
          {{ item.count }}
        </span>
      </button>
    </nav>
  </aside>
</template>
