<script setup lang="ts">
import { formatLocaleDisplayName, type LocaleCode } from '#layers/feedlog/shared/constants/locales'

const props = defineProps<{
  selectedLocale: LocaleCode
  detectedLocale: LocaleCode | null
  busy?: boolean
}>()

const emit = defineEmits<{
  switch: [locale: LocaleCode]
  dismiss: []
}>()

const { locale } = useI18n()

const selectedName = computed(() => formatLocaleDisplayName(props.selectedLocale, locale.value))
const detectedName = computed(() => props.detectedLocale ? formatLocaleDisplayName(props.detectedLocale, locale.value) : '')
</script>

<template>
  <div
    v-if="detectedLocale && detectedLocale !== selectedLocale"
    role="status"
    class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300/70 bg-amber-50/70 px-3 py-2 text-xs text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-200"
  >
    <div class="flex min-w-0 items-center gap-2">
      <Icon name="lucide:languages" size="14" class="shrink-0 text-amber-600 dark:text-amber-400" />
      <span class="leading-5">
        {{ $t('multilingual.editor.mismatchBody', { selected: selectedName, detected: detectedName }) }}
      </span>
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-7 rounded-md border-amber-300/80 bg-background px-2.5 text-xs font-semibold text-foreground hover:bg-secondary"
        :disabled="busy"
        @click="emit('switch', detectedLocale)"
      >
        {{ $t('multilingual.editor.switchLocale', { detected: detectedName }) }}
      </Button>
      <button
        type="button"
        :aria-label="$t('widget.close')"
        class="flex h-7 w-7 items-center justify-center rounded-md text-amber-700 hover:bg-amber-200/50 dark:text-amber-300 dark:hover:bg-amber-900/40"
        @click="emit('dismiss')"
      >
        <Icon name="lucide:x" size="14" />
      </button>
    </div>
  </div>
</template>
