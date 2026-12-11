<script setup lang="ts">
import { SUPPORTED_LOCALES, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import type { TranslateSyncProgress } from '~/utils/translate-sync'

export interface SyncTargetOption {
  code: LocaleCode
  hasContent: boolean
}

const props = defineProps<{
  open: boolean
  fromLocale: LocaleCode
  targets: SyncTargetOption[]
  syncing: boolean
  progress?: TranslateSyncProgress | null
  uiSource?: 'help_article' | 'changelog'
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  confirm: [targetLocales: LocaleCode[]]
}>()

const selected = ref<LocaleCode[]>([])

watch(
  () => [props.open, props.targets.map(t => t.code).join(',')] as const,
  ([isOpen]) => {
    if (isOpen) {
      selected.value = props.targets.map(t => t.code)
    }
  },
  { immediate: true },
)

const fromLocaleName = computed(() =>
  SUPPORTED_LOCALES.find(l => l.code === props.fromLocale)?.name ?? props.fromLocale,
)

function localeInfo(code: LocaleCode) {
  return SUPPORTED_LOCALES.find(l => l.code === code)
}

function toggleTarget(code: LocaleCode) {
  if (props.syncing) return
  if (selected.value.includes(code)) {
    selected.value = selected.value.filter(c => c !== code)
  } else {
    selected.value = [...selected.value, code]
  }
}

const allSelected = computed(() => props.targets.length > 0 && selected.value.length === props.targets.length)

function toggleAll() {
  if (props.syncing) return
  selected.value = allSelected.value ? [] : props.targets.map(t => t.code)
}

function handleConfirm() {
  if (props.syncing || !selected.value.length) return
  emit('confirm', [...selected.value])
}
</script>

<template>
  <Dialog :open="open" @update:open="!syncing && emit('update:open', $event)">
    <DialogContent class="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Icon name="lucide:sparkles" size="16" class="text-primary" />
          {{ $t('multilingual.sync.dialogTitle', { lang: fromLocaleName }) }}
        </DialogTitle>
        <DialogDescription>
          {{ $t('multilingual.sync.dialogDesc') }}
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3 py-2">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold text-muted-foreground">
            {{ $t('multilingual.sync.targetLabel', { selected: selected.length, total: targets.length }) }}
          </span>
          <button
            v-if="targets.length > 1"
            type="button"
            class="text-xs font-semibold text-primary hover:underline disabled:opacity-50"
            :disabled="syncing"
            @click="toggleAll"
          >
            {{ allSelected ? $t('multilingual.sync.deselectAll') : $t('multilingual.sync.selectAll') }}
          </button>
        </div>

        <div class="max-h-64 space-y-1.5 overflow-y-auto pr-1">
          <label
            v-for="item in targets"
            :key="item.code"
            class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm transition-colors"
            :class="[
              selected.includes(item.code) ? 'border-primary/40 bg-primary/5' : 'border-border bg-background hover:bg-muted/30',
              syncing ? 'cursor-default opacity-70' : 'cursor-pointer',
            ]"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <input
                type="checkbox"
                :checked="selected.includes(item.code)"
                :disabled="syncing"
                class="size-4 shrink-0 accent-primary"
                @change="toggleTarget(item.code)"
              >
              <span class="truncate font-medium text-foreground">{{ localeInfo(item.code)?.name ?? item.code }}</span>
              <span
                v-if="localeInfo(item.code)?.englishName && localeInfo(item.code)?.englishName !== localeInfo(item.code)?.name"
                class="truncate text-xs text-muted-foreground"
              >
                {{ localeInfo(item.code)?.englishName }}
              </span>
            </div>
            <template v-if="syncing && progress?.statuses?.[item.code]">
              <Icon
                v-if="progress.statuses[item.code] === 'running'"
                name="lucide:loader-2"
                size="14"
                class="shrink-0 animate-spin text-primary"
              />
              <Icon
                v-else-if="progress.statuses[item.code] === 'done'"
                name="lucide:check"
                size="14"
                class="shrink-0 text-emerald-600"
              />
              <Icon
                v-else-if="progress.statuses[item.code] === 'failed'"
                name="lucide:alert-circle"
                size="14"
                class="shrink-0 text-destructive"
              />
              <Icon
                v-else
                name="lucide:clock"
                size="14"
                class="shrink-0 text-muted-foreground/60"
              />
            </template>
            <span
              v-else-if="item.hasContent"
              class="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
            >
              {{ $t('multilingual.sync.willOverwrite') }}
            </span>
          </label>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" :disabled="syncing" @click="emit('update:open', false)">
          {{ $t('common.cancel') }}
        </Button>
        <Button
          type="button"
          :disabled="syncing || !selected.length"
          data-fdl-action="content_translate_sync"
          :data-fdl-source="uiSource"
          @click="handleConfirm"
        >
          <Icon v-if="syncing" name="lucide:loader-2" size="14" class="mr-1.5 animate-spin" />
          <Icon v-else name="lucide:sparkles" size="14" class="mr-1.5" />
          {{ syncing ? (progress ? `${$t('multilingual.sync.syncing')} (${progress.done}/${progress.total})` : $t('multilingual.sync.syncing')) : $t('multilingual.sync.confirmBtn', { count: selected.length }) }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
