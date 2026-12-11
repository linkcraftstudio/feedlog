<script setup lang="ts">
/**
 * Uniform 32px icon button for the reply composer toolbar.
 * Every composer tool (attach, translate, future AI writing, templates…) renders through this,
 * so adding a tool never changes the toolbar layout. Works as a DropdownMenuTrigger child.
 */
defineProps<{
  text?: string
  icon: string
  label: string
  active?: boolean
  loading?: boolean
  disabled?: boolean
}>()
</script>

<template>
  <button
    type="button"
    class="relative inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
    :class="[text ? 'gap-1 px-1.5' : 'w-8',
      active
        ? 'bg-secondary text-primary'
        : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground data-[state=open]:bg-secondary/60 data-[state=open]:text-foreground'
    ]"
    :disabled="disabled || loading"
    :title="label"
    :aria-label="label"
  >
    <Icon :name="loading ? 'lucide:loader-2' : icon" size="16" :class="loading ? 'animate-spin' : ''" />
    <span v-if="text" class="hidden text-xs @min-[24rem]/thread:inline">{{ text }}</span>
  </button>
</template>
