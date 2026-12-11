<script setup lang="ts">
/**
 * Menu body for the composer "Translate" tool. Rendered inside a <DropdownMenu> by Composer.vue.
 * Flat single-level menu: search bar, directly clickable scrollable language list (active target
 * hoisted to top if far down), and auto-translate preference switch in the footer.
 */
import {
  formatLocaleDisplayName,
  INBOX_COMMON_LANGUAGES,
  normalizeLanguageCode,
} from '#layers/feedlog/shared/constants/locales'

const props = defineProps<{
  targetLocale: string | null
  customerLocale?: string | null
  autoTranslate: boolean
}>()

const emit = defineEmits<{
  selectTarget: [code: string]
  toggleAuto: [enabled: boolean]
}>()

const { t, locale } = useI18n()
const query = ref('')

const display = (code: string | null | undefined) => formatLocaleDisplayName(code, locale.value)
const targetName = computed(() => display(props.targetLocale))

const options = computed(() => {
  const list = [...INBOX_COMMON_LANGUAGES]
  const ensureIncluded = (raw: string | null | undefined) => {
    const norm = normalizeLanguageCode(raw)
    if (norm && !list.some(l => l.code === norm)) {
      const label = display(norm)
      list.unshift({ code: norm, name: label, englishName: label })
    }
    return norm
  }
  const customerNorm = ensureIncluded(props.customerLocale)
  const activeTarget = ensureIncluded(props.targetLocale)

  const q = query.value.trim().toLowerCase()
  if (!q) {
    const hoist = (code: string | null) => {
      if (!code) return
      const idx = list.findIndex(l => l.code === code)
      if (idx > 5) {
        const [item] = list.splice(idx, 1)
        if (item) list.unshift(item)
      }
    }
    hoist(customerNorm)
    hoist(activeTarget)
    return list
  }

  const matched = list.filter(l =>
    l.name.toLowerCase().includes(q)
    || l.englishName.toLowerCase().includes(q)
    || l.code.toLowerCase().includes(q)
    || display(l.code).toLowerCase().includes(q),
  )
  const custom = normalizeLanguageCode(q)
  if (custom && !matched.some(l => l.code === custom)) {
    matched.push({ code: custom, name: display(custom), englishName: custom })
  }
  return matched
})

function pick(code: string) {
  query.value = ''
  emit('selectTarget', code)
}
</script>

<template>
  <DropdownMenuContent side="top" align="start" :side-offset="6" class="w-64 overflow-hidden p-0">
    <div class="flex items-center gap-2 border-b border-border px-2.5 py-2">
      <Icon name="lucide:search" size="13" class="shrink-0 text-muted-foreground" />
      <input
        v-model="query"
        type="text"
        data-testid="inbox-translate-search"
        :placeholder="t('multilingual.inbox.searchLanguage')"
        class="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
        @keydown.stop
        @click.stop
      >
      <button
        v-if="query"
        type="button"
        class="grid size-4 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground hover:text-foreground"
        @click.stop="query = ''"
      >
        <Icon name="lucide:x" size="11" />
      </button>
    </div>

    <div class="scrollbar-subtle max-h-56 overflow-y-auto p-1">
      <p v-if="!options.length" class="px-2 py-4 text-center text-xs text-muted-foreground">
        {{ t('multilingual.inbox.noLanguageFound') }}
      </p>
      <DropdownMenuItem
        v-for="loc in options"
        :key="loc.code"
        :data-testid="`inbox-translate-option-${loc.code}`"
        data-fdl-action="inbox_reply_translate"
        data-fdl-source="menu"
        class="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs focus:bg-secondary focus:text-foreground"
        @select="pick(loc.code)"
      >
        <span class="inline-flex min-w-0 items-baseline gap-1.5">
          <span class="truncate">{{ loc.name }}</span>
          <span v-if="loc.englishName !== loc.name" class="truncate text-[11px] text-muted-foreground">{{ loc.englishName }}</span>
        </span>
        <Icon v-if="normalizeLanguageCode(targetLocale) === loc.code" name="lucide:check" size="13" class="shrink-0 text-primary" />
      </DropdownMenuItem>
    </div>

    <label class="flex cursor-pointer items-center justify-between gap-2 border-t border-border bg-muted/25 px-3 py-2 text-xs">
      <div class="min-w-0">
        <p class="font-medium text-foreground">{{ t('multilingual.inbox.autoTranslateReplies') }}</p>
        <p class="truncate text-[11px] text-muted-foreground">
          {{ targetLocale ? t('multilingual.inbox.autoTranslateRepliesDesc', { lang: targetName }) : t('multilingual.inbox.chooseTargetLang') }}
        </p>
      </div>
      <Switch
        data-testid="inbox-auto-translate-replies-switch"
        :disabled="!targetLocale"
        data-fdl-action="inbox_auto_translate_replies_toggle"
        data-fdl-source="menu"
        :model-value="Boolean(targetLocale && autoTranslate)"
        @update:model-value="emit('toggleAuto', Boolean($event))"
      />
    </label>
  </DropdownMenuContent>
</template>
