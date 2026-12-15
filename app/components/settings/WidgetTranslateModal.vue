<script setup lang="ts">
import {
  AGENT_DEFAULT_LOCALE,
  AGENT_NAME_MAX_LENGTH,
  AGENT_SUPPORTED_LOCALES,
  AGENT_WELCOME_MESSAGE_MAX_LENGTH,
  type AgentLocale,
} from '#layers/feedlog/shared/constants/agent-settings'
import type { I18nTranslateResponse, I18nTranslateScope } from '#layers/feedlog/shared/schemas/i18n-translate'

const props = withDefaults(defineProps<{
  open: boolean
  field: 'name' | 'welcome'
  sourceLocale: AgentLocale
  sourceText: string
  defaultLocale?: AgentLocale
  availableLocales?: readonly AgentLocale[]
}>(), {
  defaultLocale: AGENT_DEFAULT_LOCALE,
  availableLocales: undefined,
})

const emit = defineEmits<{
  'update:open': [value: boolean]
  apply: [translations: Partial<Record<AgentLocale, string>>]
}>()

const { t } = useI18n()

const isWelcome = computed(() => props.field === 'welcome')
const maxLength = computed(() => (isWelcome.value ? AGENT_WELCOME_MESSAGE_MAX_LENGTH : AGENT_NAME_MAX_LENGTH))
const scope = computed<I18nTranslateScope>(() => (isWelcome.value ? 'widget_welcome_message' : 'widget_agent_name'))
const fieldLabel = computed(() => t(isWelcome.value ? 'settings.widget.welcomeMessageLabel' : 'settings.widget.agentNameLabel'))

const targetLocales = computed(() => {
  const allowed = props.availableLocales?.length ? new Set(props.availableLocales) : null
  return AGENT_SUPPORTED_LOCALES
    .filter(loc => loc.code !== props.sourceLocale && (!allowed || allowed.has(loc.code)))
    .sort((a, b) => {
      if (a.code === props.defaultLocale) return -1
      if (b.code === props.defaultLocale) return 1
      return 0
    })
})

const sourceLocaleInfo = computed(() =>
  AGENT_SUPPORTED_LOCALES.find(loc => loc.code === props.sourceLocale) ?? AGENT_SUPPORTED_LOCALES[0]!,
)

const dropdownOpen = ref(false)
const langSearch = ref('')
const selectedCodes = ref<AgentLocale[]>([])
const translating = ref(false)
const hasTranslated = ref(false)
const requestError = ref<string | null>(null)
const previews = ref<Partial<Record<AgentLocale, string>>>({})
const failedLocales = ref<AgentLocale[]>([])
const applyCodes = ref<AgentLocale[]>([])

watch(() => props.open, (isOpen) => {
  if (!isOpen) return
  selectedCodes.value = targetLocales.value.map(l => l.code)
  previews.value = {}
  failedLocales.value = []
  applyCodes.value = []
  hasTranslated.value = false
  translating.value = false
  requestError.value = null
  dropdownOpen.value = false
  langSearch.value = ''
})

const filteredTargetLocales = computed(() => {
  const q = langSearch.value.trim().toLowerCase()
  if (!q) return targetLocales.value
  return targetLocales.value.filter(loc =>
    loc.label.toLowerCase().includes(q)
    || loc.nativeLabel.toLowerCase().includes(q)
    || loc.code.toLowerCase().includes(q),
  )
})

const allSelected = computed(() =>
  targetLocales.value.length > 0 && selectedCodes.value.length === targetLocales.value.length,
)

const dropdownSummary = computed(() => {
  if (!selectedCodes.value.length) return t('settings.widget.translateSelectLanguages')
  if (allSelected.value) return t('settings.widget.translateAllLanguages', { count: selectedCodes.value.length })
  if (selectedCodes.value.length <= 2) {
    return selectedCodes.value
      .map(c => targetLocales.value.find(l => l.code === c)?.label ?? c)
      .join(', ')
  }
  return t('settings.widget.translateSomeLanguages', { count: selectedCodes.value.length, total: targetLocales.value.length })
})

const visibleResultCodes = computed(() =>
  selectedCodes.value.filter(code => previews.value[code] !== undefined || failedLocales.value.includes(code)),
)

const activeApplyCount = computed(() =>
  visibleResultCodes.value.filter(code => applyCodes.value.includes(code) && !!(previews.value[code] ?? '').trim()).length,
)

function localeBadge(code: string) {
  return AGENT_SUPPORTED_LOCALES.find(l => l.code === code)?.shortBadge ?? code.toUpperCase()
}

function toggleSelectAll() {
  selectedCodes.value = allSelected.value ? [] : targetLocales.value.map(l => l.code)
}

function toggleTarget(code: AgentLocale) {
  if (selectedCodes.value.includes(code)) {
    selectedCodes.value = selectedCodes.value.filter(c => c !== code)
  }
  else {
    selectedCodes.value = [...selectedCodes.value, code]
  }
}

function toggleApplyCode(code: AgentLocale) {
  if (applyCodes.value.includes(code)) {
    applyCodes.value = applyCodes.value.filter(c => c !== code)
  }
  else {
    applyCodes.value = [...applyCodes.value, code]
  }
}

async function runTranslation() {
  if (!selectedCodes.value.length || translating.value) return
  if (!props.sourceText.trim()) {
    requestError.value = t('settings.widget.translateSourceEmpty')
    return
  }
  dropdownOpen.value = false
  translating.value = true
  requestError.value = null
  try {
    const res = await $fetch<I18nTranslateResponse>('/api/admin/i18n/translate', {
      method: 'POST',
      body: {
        scope: scope.value,
        sourceLocale: props.sourceLocale,
        sourceText: props.sourceText.trim(),
        targetLocales: selectedCodes.value,
      },
    })
    const nextPreviews: Partial<Record<AgentLocale, string>> = { ...previews.value }
    const nextApply = new Set<AgentLocale>(applyCodes.value)
    for (const code of selectedCodes.value) {
      if (res.translations[code]) {
        nextPreviews[code] = res.translations[code]
        nextApply.add(code)
      }
      else {
        nextPreviews[code] = nextPreviews[code] ?? ''
        nextApply.delete(code)
      }
    }
    previews.value = nextPreviews
    failedLocales.value = res.failedLocales
    applyCodes.value = [...nextApply]
    hasTranslated.value = true
  }
  catch (err) {
    requestError.value = (err as { data?: { message?: string } })?.data?.message || 'Failed to translate'
  }
  finally {
    translating.value = false
  }
}

function onEditPreview(code: AgentLocale, value: string) {
  previews.value[code] = value
  if (value.trim() && !applyCodes.value.includes(code)) {
    applyCodes.value = [...applyCodes.value, code]
  }
}

function confirmApply() {
  const output: Partial<Record<AgentLocale, string>> = {}
  for (const code of visibleResultCodes.value) {
    if (!applyCodes.value.includes(code)) continue
    const trimmed = (previews.value[code] ?? '').trim()
    if (!trimmed) continue
    output[code] = trimmed.slice(0, maxLength.value)
  }
  emit('apply', output)
  emit('update:open', false)
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-3xl max-h-[86dvh] flex flex-col p-0 gap-0 overflow-hidden">
      <DialogHeader class="px-5 py-3.5 border-b border-border shrink-0">
        <DialogTitle class="font-heading text-sm font-bold flex items-center gap-2">
          <Icon name="lucide:languages" size="16" class="text-primary" />
          <span>{{ t(isWelcome ? 'settings.widget.translateModalTitleWelcome' : 'settings.widget.translateModalTitleName') }}</span>
        </DialogTitle>
        <DialogDescription class="sr-only">
          {{ t('settings.widget.translateModalDesc', { field: fieldLabel, language: sourceLocaleInfo.label }) }}
        </DialogDescription>
      </DialogHeader>

      <div class="px-5 py-3 border-b border-border bg-secondary/30 space-y-2.5 shrink-0">
        <div class="flex items-start gap-2.5 text-xs">
          <span class="inline-flex rounded bg-background border border-border px-1.5 py-0.5 text-[10px] font-bold text-foreground shrink-0 mt-0.5">
            {{ localeBadge(sourceLocaleInfo.code) }}
          </span>
          <p class="min-w-0 flex-1 text-foreground/90 leading-snug line-clamp-2">
            {{ sourceText.trim() || '—' }}
          </p>
          <i18n-t
            v-if="isWelcome && sourceText.includes('{name}')"
            keypath="settings.widget.translatePreservesName"
            tag="span"
            class="text-[10px] text-muted-foreground shrink-0 mt-0.5 hidden sm:inline"
          >
            <template #token>
              <code class="px-1 rounded bg-background border border-border font-mono">{name}</code>
            </template>
          </i18n-t>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-muted-foreground shrink-0">{{ t('settings.widget.translateTargetLabel') }}</span>

          <Popover v-model:open="dropdownOpen">
            <PopoverTrigger as-child>
              <button
                type="button"
                class="h-8 min-w-52 px-3 rounded-lg border border-border bg-background hover:bg-secondary/60 text-xs font-medium text-foreground inline-flex items-center justify-between gap-2 transition-colors"
              >
                <span class="inline-flex items-center gap-1.5 truncate">
                  <Icon name="lucide:globe" size="13" class="text-muted-foreground shrink-0" />
                  <span class="truncate">{{ dropdownSummary }}</span>
                </span>
                <Icon name="lucide:chevron-down" size="13" class="text-muted-foreground shrink-0" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" class="w-64 p-0 overflow-hidden">
              <div class="border-b border-border px-2.5 py-2 flex items-center justify-between gap-2">
                <input
                  v-model="langSearch"
                  type="text"
                  :placeholder="t('settings.widget.searchLanguages')"
                  class="min-w-0 flex-1 bg-transparent text-xs focus:outline-none placeholder:text-muted-foreground"
                >
                <button
                  type="button"
                  class="text-[11px] font-semibold text-primary hover:underline shrink-0"
                  @click="toggleSelectAll"
                >
                  {{ t(allSelected ? 'settings.widget.translateClear' : 'settings.widget.translateAll') }}
                </button>
              </div>
              <div class="max-h-60 overflow-y-auto p-1">
                <label
                  v-for="loc in filteredTargetLocales"
                  :key="loc.code"
                  class="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-secondary/60 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    :checked="selectedCodes.includes(loc.code)"
                    class="size-3.5 rounded border-border accent-primary shrink-0"
                    @change="toggleTarget(loc.code)"
                  >
                  <span class="inline-flex min-w-10 justify-center rounded bg-secondary px-1 py-0.5 text-[10px] font-bold text-muted-foreground shrink-0">
                    {{ localeBadge(loc.code) }}
                  </span>
                  <span class="truncate flex-1 text-foreground">{{ loc.nativeLabel }}</span>
                  <span
                    v-if="loc.code === defaultLocale"
                    class="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary shrink-0"
                  >
                    {{ t('settings.widget.defaultLanguageBadge') }}
                  </span>
                </label>
                <p v-if="!filteredTargetLocales.length" class="px-3 py-4 text-center text-xs text-muted-foreground">
                  {{ t('settings.widget.noMatchingLanguages') }}
                </p>
              </div>
            </PopoverContent>
          </Popover>

          <button
            type="button"
            class="h-8 px-3.5 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5 transition-opacity"
            :disabled="!selectedCodes.length || translating || !sourceText.trim()"
            @click="runTranslation"
          >
            <Icon
              :name="translating ? 'lucide:loader-2' : 'lucide:sparkles'"
              size="13"
              :class="translating && 'animate-spin'"
            />
            <span>
              {{ translating
                ? t('settings.widget.translating')
                : hasTranslated
                  ? t('settings.widget.translateRetryAction', { count: selectedCodes.length })
                  : t('settings.widget.translateAction', { count: selectedCodes.length }) }}
            </span>
          </button>
        </div>

        <p v-if="requestError" class="text-xs text-destructive" role="alert">
          {{ requestError }}
        </p>
        <p v-else-if="failedLocales.length" class="text-xs text-amber-700 dark:text-amber-300" role="status">
          {{ t('settings.widget.translateFailedHint', { locales: failedLocales.join(', ') }) }}
        </p>
      </div>

      <div class="flex-1 overflow-y-auto min-h-[260px]">
        <div
          v-if="!hasTranslated && !translating"
          class="h-full min-h-[240px] flex flex-col items-center justify-center px-6 py-8 text-center text-muted-foreground"
        >
          <div class="size-10 rounded-xl bg-secondary flex items-center justify-center mb-2.5 text-primary">
            <Icon name="lucide:languages" size="20" />
          </div>
          <p class="text-xs font-medium text-foreground">
            {{ t('settings.widget.translateReady', { count: selectedCodes.length }) }}
          </p>
        </div>

        <div
          v-else-if="translating"
          class="h-full min-h-[240px] flex flex-col items-center justify-center gap-2.5 text-xs text-muted-foreground"
        >
          <Icon name="lucide:loader-2" size="20" class="animate-spin text-primary" />
          <span>{{ t('settings.widget.translating') }}</span>
        </div>

        <div v-else class="divide-y divide-border">
          <div
            v-for="code in visibleResultCodes"
            :key="code"
            class="px-5 py-2 flex gap-2.5 transition-colors"
            :class="[
              isWelcome ? 'items-start' : 'items-center',
              applyCodes.includes(code) ? 'bg-background' : 'bg-secondary/25 opacity-60',
            ]"
          >
            <input
              type="checkbox"
              :checked="applyCodes.includes(code)"
              class="size-3.5 rounded border-border accent-primary shrink-0 cursor-pointer"
              :class="isWelcome && 'mt-2'"
              :aria-label="code"
              @change="toggleApplyCode(code)"
            >
            <div
              class="w-44 shrink-0 flex items-center gap-1.5 min-w-0"
              :class="isWelcome && 'mt-1.5'"
            >
              <span class="inline-flex min-w-10 justify-center rounded bg-secondary px-1.5 py-0.5 text-[10px] font-bold text-muted-foreground shrink-0">
                {{ localeBadge(code) }}
              </span>
              <span
                class="text-xs font-medium text-foreground truncate"
                :title="AGENT_SUPPORTED_LOCALES.find(l => l.code === code)?.label"
              >
                {{ AGENT_SUPPORTED_LOCALES.find(l => l.code === code)?.nativeLabel }}
              </span>
              <span
                v-if="failedLocales.includes(code)"
                class="rounded bg-destructive/10 px-1 py-0.5 text-[9px] font-medium text-destructive shrink-0"
              >
                {{ t('settings.widget.translateFailedBadge') }}
              </span>
              <span
                v-else-if="code === defaultLocale"
                class="rounded bg-primary/10 px-1 py-0.5 text-[9px] font-medium text-primary shrink-0"
              >
                {{ t('settings.widget.defaultLanguageBadge') }}
              </span>
            </div>
            <textarea
              v-if="isWelcome"
              :value="previews[code] ?? ''"
              rows="2"
              :maxlength="maxLength"
              class="min-w-0 flex-1 px-2.5 py-1.5 rounded-md border border-border bg-card text-xs leading-snug text-foreground focus:outline-none focus:border-primary resize-none transition-colors"
              @input="onEditPreview(code, ($event.target as HTMLTextAreaElement).value)"
            />
            <input
              v-else
              :value="previews[code] ?? ''"
              type="text"
              :maxlength="maxLength"
              class="min-w-0 flex-1 h-8 px-2.5 rounded-md border border-border bg-card text-xs text-foreground focus:outline-none focus:border-primary transition-colors"
              @input="onEditPreview(code, ($event.target as HTMLInputElement).value)"
            >
          </div>
        </div>
      </div>

      <DialogFooter class="px-5 py-3 border-t border-border bg-secondary/20 flex items-center justify-between gap-2 shrink-0 sm:justify-between">
        <i18n-t keypath="settings.widget.translateFooterHint" tag="p" class="text-[11px] text-muted-foreground">
          <template #save>
            <strong>{{ t('settings.widget.saveChanges') }}</strong>
          </template>
        </i18n-t>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="h-8 px-3.5 rounded-lg border border-border bg-background text-xs font-semibold hover:bg-secondary transition-colors"
            @click="emit('update:open', false)"
          >
            {{ t('settings.widget.cancel') }}
          </button>
          <button
            type="button"
            class="h-8 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-heading font-bold hover:opacity-90 disabled:opacity-45 inline-flex items-center gap-1.5 transition-opacity"
            :disabled="!hasTranslated || !activeApplyCount"
            @click="confirmApply"
          >
            <Icon name="lucide:check" size="13" />
            <span>{{ t('settings.widget.translateApply', { count: activeApplyCount }) }}</span>
          </button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
