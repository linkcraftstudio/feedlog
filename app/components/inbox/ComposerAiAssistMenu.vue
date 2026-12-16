<script setup lang="ts">
import type { RewriteAction } from '#layers/feedlog/shared/inbox/schemas'

defineProps<{
  disabled: boolean
}>()

const emit = defineEmits<{
  select: [action: RewriteAction]
}>()

const { t } = useI18n()

const items: { id: RewriteAction; icon: string; labelKey: string }[] = [
  { id: 'improve', icon: 'lucide:wand-sparkles', labelKey: 'inbox.aiAssist.improve' },
  { id: 'expand', icon: 'lucide:maximize-2', labelKey: 'inbox.aiAssist.expand' },
  { id: 'shorten', icon: 'lucide:minimize-2', labelKey: 'inbox.aiAssist.shorten' },
]
</script>

<template>
  <DropdownMenuContent side="top" align="start" :side-offset="6" class="w-56 p-1">
    <div class="flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] font-medium text-muted-foreground">
      <span>{{ t('inbox.aiAssist.rewrite') }}</span>
      <span v-if="disabled" class="font-normal opacity-80">{{ t('inbox.aiAssist.typeDraftFirst') }}</span>
    </div>
    <DropdownMenuItem
      v-for="item in items"
      :key="item.id"
      :data-testid="`inbox-ai-rewrite-${item.id}`"
      :disabled="disabled"
      class="gap-2 rounded-md px-2 py-1.5 text-xs focus:bg-secondary focus:text-foreground"
      @select="emit('select', item.id)"
    >
      <Icon :name="item.icon" size="14" class="shrink-0 text-muted-foreground" />
      <span>{{ t(item.labelKey) }}</span>
    </DropdownMenuItem>
  </DropdownMenuContent>
</template>
