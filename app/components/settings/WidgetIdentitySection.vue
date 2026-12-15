<script setup lang="ts">
import { toast } from 'vue-sonner'
import {
  AGENT_DEFAULT_LOCALE,
  AGENT_NAME_MAX_LENGTH,
  AGENT_SUPPORTED_LOCALES,
  AGENT_WELCOME_MESSAGE_MAX_LENGTH,
  type AgentLocale,
  type LocalizedTextMap,
} from '#layers/feedlog/shared/constants/agent-settings'

const props = withDefaults(defineProps<{
  agentName: LocalizedTextMap
  welcomeMessage: LocalizedTextMap
  defaultLocale?: AgentLocale
  supportedLocales?: readonly AgentLocale[]
  disabled?: boolean
}>(), {
  defaultLocale: AGENT_DEFAULT_LOCALE,
  supportedLocales: () => [AGENT_DEFAULT_LOCALE, 'zh'],
})

const emit = defineEmits<{
  'update:agentName': [value: LocalizedTextMap]
  'update:welcomeMessage': [value: LocalizedTextMap]
}>()

const { t } = useI18n()
const localePath = useLocalePath()

const enabledLocales = computed(() => {
  const allowed = new Set(props.supportedLocales.length ? props.supportedLocales : [props.defaultLocale])
  const list = AGENT_SUPPORTED_LOCALES.filter(loc => allowed.has(loc.code))
  const effective = list.length ? list : AGENT_SUPPORTED_LOCALES.filter(loc => loc.code === props.defaultLocale)
  return [...effective].sort((a, b) => {
    if (a.code === props.defaultLocale) return -1
    if (b.code === props.defaultLocale) return 1
    return 0
  })
})

const nameLocale = ref<AgentLocale>(props.defaultLocale)
const namePickerOpen = ref(false)
const nameSearchQuery = ref('')

const welcomeLocale = ref<AgentLocale>(props.defaultLocale)
const welcomePickerOpen = ref(false)
const welcomeSearchQuery = ref('')
const welcomeTextarea = ref<HTMLTextAreaElement | null>(null)

const translateModalOpen = ref(false)
const translateField = ref<'name' | 'welcome'>('welcome')
const translateSourceLocale = ref<AgentLocale>(props.defaultLocale)

watch(enabledLocales, (locales) => {
  const codes = new Set(locales.map(l => l.code))
  if (!codes.has(nameLocale.value)) nameLocale.value = locales[0]?.code ?? props.defaultLocale
  if (!codes.has(welcomeLocale.value)) welcomeLocale.value = locales[0]?.code ?? props.defaultLocale
}, { immediate: true })

const nameLocaleInfo = computed(() =>
  enabledLocales.value.find(l => l.code === nameLocale.value) ?? enabledLocales.value[0] ?? AGENT_SUPPORTED_LOCALES[0]!,
)
const welcomeLocaleInfo = computed(() =>
  enabledLocales.value.find(l => l.code === welcomeLocale.value) ?? enabledLocales.value[0] ?? AGENT_SUPPORTED_LOCALES[0]!,
)

function filterLocales(query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return enabledLocales.value
  return enabledLocales.value.filter(loc =>
    loc.label.toLowerCase().includes(q)
    || loc.nativeLabel.toLowerCase().includes(q)
    || loc.code.toLowerCase().includes(q),
  )
}

const filteredNameLocales = computed(() => filterLocales(nameSearchQuery.value))
const filteredWelcomeLocales = computed(() => filterLocales(welcomeSearchQuery.value))

function selectNameLocale(code: AgentLocale) {
  nameLocale.value = code
  namePickerOpen.value = false
  nameSearchQuery.value = ''
}

function selectWelcomeLocale(code: AgentLocale) {
  welcomeLocale.value = code
  welcomePickerOpen.value = false
  welcomeSearchQuery.value = ''
}

function updateNameField(locale: AgentLocale, value: string) {
  emit('update:agentName', { ...props.agentName, [locale]: value })
}

function updateWelcomeField(locale: AgentLocale, value: string) {
  emit('update:welcomeMessage', { ...props.welcomeMessage, [locale]: value })
}

const resolvedWelcomeName = computed(() => {
  return props.agentName[welcomeLocale.value]?.trim()
    || props.agentName[props.defaultLocale]?.trim()
    || props.agentName[AGENT_DEFAULT_LOCALE]?.trim()
    || t('widget.messageAI')
})

const currentWelcomeText = computed(() => props.welcomeMessage[welcomeLocale.value] ?? '')
const renderedWelcomePreview = computed(() => currentWelcomeText.value.replaceAll('{name}', resolvedWelcomeName.value))

function insertNamePlaceholder() {
  const el = welcomeTextarea.value
  const current = currentWelcomeText.value
  if (!el) {
    updateWelcomeField(welcomeLocale.value, `${current}{name}`)
    return
  }
  const start = el.selectionStart ?? current.length
  const end = el.selectionEnd ?? current.length
  const next = `${current.slice(0, start)}{name}${current.slice(end)}`
  updateWelcomeField(welcomeLocale.value, next.slice(0, AGENT_WELCOME_MESSAGE_MAX_LENGTH))
  nextTick(() => {
    el.focus()
    el.setSelectionRange(start + 6, start + 6)
  })
}

const translateSourceText = computed(() =>
  translateField.value === 'welcome'
    ? (props.welcomeMessage[translateSourceLocale.value] ?? '')
    : (props.agentName[translateSourceLocale.value] ?? ''),
)

function openTranslateModal(field: 'name' | 'welcome') {
  const sourceLocale = field === 'name' ? nameLocale.value : welcomeLocale.value
  const source = field === 'name' ? (props.agentName[sourceLocale] ?? '') : (props.welcomeMessage[sourceLocale] ?? '')
  if (!source.trim()) {
    toast.error(t('settings.widget.translateSourceEmpty'))
    return
  }
  translateField.value = field
  translateSourceLocale.value = sourceLocale
  translateModalOpen.value = true
}

function onApplyTranslations(translations: Partial<Record<AgentLocale, string>>) {
  const count = Object.keys(translations).length
  if (!count) return
  if (translateField.value === 'name') {
    emit('update:agentName', { ...props.agentName, ...translations })
  }
  else {
    emit('update:welcomeMessage', { ...props.welcomeMessage, ...translations })
  }
  const label = t(translateField.value === 'name' ? 'settings.widget.agentNameLabel' : 'settings.widget.welcomeMessageLabel')
  toast.success(t('settings.widget.translateAppliedToast', { field: label, count }))
}
</script>

<template>
  <fieldset :disabled="disabled" class="dashboard-panel-body space-y-6 min-w-0">
    <!-- Agent Name -->
    <div class="space-y-3">
      <div class="flex items-start justify-between gap-4">
        <div>
          <label for="widget-agent-name" class="text-xs font-semibold text-foreground">
            {{ t('settings.widget.agentNameLabel') }}
          </label>
          <p class="text-xs text-muted-foreground mt-0.5">
            {{ t('settings.widget.agentNameDesc') }}
          </p>
        </div>

        <Popover v-model:open="namePickerOpen">
          <PopoverTrigger as-child>
            <button
              type="button"
              class="h-8 px-3 rounded-lg border border-border bg-card hover:bg-secondary/60 text-xs font-medium text-foreground shadow-2xs transition-colors inline-flex items-center gap-1.5 shrink-0"
            >
              <Icon name="lucide:languages" size="14" class="text-muted-foreground" />
              <span>{{ nameLocaleInfo.nativeLabel }}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" class="w-64 p-0 overflow-hidden">
            <div class="border-b border-border px-3 py-2">
              <input
                v-model="nameSearchQuery"
                type="text"
                :placeholder="t('settings.widget.searchLanguages')"
                class="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              >
            </div>
            <div class="max-h-64 overflow-y-auto p-1">
              <button
                v-for="loc in filteredNameLocales"
                :key="loc.code"
                type="button"
                class="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors"
                :class="nameLocale === loc.code
                  ? 'bg-secondary/80 text-foreground font-semibold'
                  : 'text-foreground/90 hover:bg-secondary/50'"
                @click="selectNameLocale(loc.code)"
              >
                <span class="inline-flex min-w-10 justify-center rounded bg-secondary px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-muted-foreground">
                  {{ loc.shortBadge }}
                </span>
                <span class="min-w-0 flex-1 truncate">
                  {{ loc.nativeLabel }}
                </span>
                <span
                  v-if="loc.code === defaultLocale"
                  class="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary shrink-0"
                >
                  {{ t('settings.widget.defaultLanguageBadge') }}
                </span>
                <Icon
                  v-if="nameLocale === loc.code"
                  name="lucide:check"
                  size="14"
                  class="text-muted-foreground shrink-0"
                />
              </button>
              <p v-if="!filteredNameLocales.length" class="px-3 py-4 text-center text-xs text-muted-foreground">
                {{ t('settings.widget.noMatchingLanguages') }}
              </p>
            </div>
            <div class="border-t border-border bg-secondary/20 px-3 py-2">
              <NuxtLink
                :to="localePath('/dashboard/settings/languages')"
                class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-primary transition-colors"
                @click="namePickerOpen = false"
              >
                <Icon name="lucide:settings-2" size="11" />
                <span>{{ t('settings.widget.manageMultilingual') }}</span>
              </NuxtLink>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <input
        id="widget-agent-name"
        :value="agentName[nameLocale] ?? ''"
        type="text"
        :maxlength="AGENT_NAME_MAX_LENGTH"
        :placeholder="t('settings.widget.agentNamePlaceholder', { language: nameLocaleInfo.nativeLabel })"
        class="w-full h-10 px-3 rounded-lg border border-border bg-background text-sm focus:outline-none focus:border-primary transition-colors"
        @input="updateNameField(nameLocale, ($event.target as HTMLInputElement).value)"
      >

      <div class="flex items-center justify-end text-[11px] text-muted-foreground">
        <button
          type="button"
          class="inline-flex items-center gap-1 font-semibold text-primary hover:underline disabled:opacity-45 disabled:no-underline"
          :disabled="disabled || enabledLocales.length <= 1 || !(agentName[nameLocale] ?? '').trim()"
          @click="openTranslateModal('name')"
        >
          <Icon name="lucide:sparkles" size="11" />
          <span>{{ t('settings.widget.autoTranslate') }}</span>
        </button>
      </div>
    </div>

    <!-- Welcome Message -->
    <div class="pt-5 border-t border-border space-y-3">
      <div class="flex items-start justify-between gap-4">
        <div>
          <label for="widget-welcome-msg" class="text-xs font-semibold text-foreground">
            {{ t('settings.widget.welcomeMessageLabel') }}
          </label>
          <p class="text-xs text-muted-foreground mt-0.5">
            {{ t('settings.widget.welcomeMessageDesc') }}
          </p>
        </div>

        <Popover v-model:open="welcomePickerOpen">
          <PopoverTrigger as-child>
            <button
              type="button"
              class="h-8 px-3 rounded-lg border border-border bg-card hover:bg-secondary/60 text-xs font-medium text-foreground shadow-2xs transition-colors inline-flex items-center gap-1.5 shrink-0"
            >
              <Icon name="lucide:languages" size="14" class="text-muted-foreground" />
              <span>{{ welcomeLocaleInfo.nativeLabel }}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" class="w-64 p-0 overflow-hidden">
            <div class="border-b border-border px-3 py-2">
              <input
                v-model="welcomeSearchQuery"
                type="text"
                :placeholder="t('settings.widget.searchLanguages')"
                class="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              >
            </div>
            <div class="max-h-64 overflow-y-auto p-1">
              <button
                v-for="loc in filteredWelcomeLocales"
                :key="loc.code"
                type="button"
                class="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors"
                :class="welcomeLocale === loc.code
                  ? 'bg-secondary/80 text-foreground font-semibold'
                  : 'text-foreground/90 hover:bg-secondary/50'"
                @click="selectWelcomeLocale(loc.code)"
              >
                <span class="inline-flex min-w-10 justify-center rounded bg-secondary px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-muted-foreground">
                  {{ loc.shortBadge }}
                </span>
                <span class="min-w-0 flex-1 truncate">
                  {{ loc.nativeLabel }}
                </span>
                <span
                  v-if="loc.code === defaultLocale"
                  class="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary shrink-0"
                >
                  {{ t('settings.widget.defaultLanguageBadge') }}
                </span>
                <Icon
                  v-if="welcomeLocale === loc.code"
                  name="lucide:check"
                  size="14"
                  class="text-muted-foreground shrink-0"
                />
              </button>
              <p v-if="!filteredWelcomeLocales.length" class="px-3 py-4 text-center text-xs text-muted-foreground">
                {{ t('settings.widget.noMatchingLanguages') }}
              </p>
            </div>
            <div class="border-t border-border bg-secondary/20 px-3 py-2">
              <NuxtLink
                :to="localePath('/dashboard/settings/languages')"
                class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-primary transition-colors"
                @click="welcomePickerOpen = false"
              >
                <Icon name="lucide:settings-2" size="11" />
                <span>{{ t('settings.widget.manageMultilingual') }}</span>
              </NuxtLink>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <textarea
        id="widget-welcome-msg"
        ref="welcomeTextarea"
        :value="currentWelcomeText"
        rows="3"
        :maxlength="AGENT_WELCOME_MESSAGE_MAX_LENGTH"
        class="w-full rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm leading-relaxed focus:outline-none focus:border-primary transition-colors resize-none"
        :placeholder="t('settings.widget.welcomeMessagePlaceholder')"
        @input="updateWelcomeField(welcomeLocale, ($event.target as HTMLTextAreaElement).value)"
      />

      <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div class="flex flex-wrap items-center gap-2">
          <i18n-t keypath="settings.widget.supportsNamePlaceholder" tag="span">
            <template #token>
              <code class="px-1 py-0.5 rounded bg-secondary text-foreground font-mono text-[10px]">{name}</code>
            </template>
            <template #resolved>{{ resolvedWelcomeName }}</template>
          </i18n-t>
          <button
            type="button"
            class="text-foreground/80 hover:text-primary font-medium underline underline-offset-2"
            @click="insertNamePlaceholder"
          >
            {{ t('settings.widget.insertNamePlaceholder') }}
          </button>
        </div>

        <button
          type="button"
          class="inline-flex items-center gap-1 font-semibold text-primary hover:underline shrink-0 disabled:opacity-45 disabled:no-underline"
          :disabled="disabled || enabledLocales.length <= 1 || !currentWelcomeText.trim()"
          @click="openTranslateModal('welcome')"
        >
          <Icon name="lucide:sparkles" size="11" />
          <span>{{ t('settings.widget.autoTranslate') }}</span>
        </button>
      </div>

      <div
        v-if="currentWelcomeText.includes('{name}')"
        class="rounded-lg bg-secondary/45 px-3 py-2 text-xs text-muted-foreground"
      >
        <span class="text-[10px] font-bold uppercase tracking-wider mr-1.5">{{ t('settings.widget.previewLabel') }}</span>
        <span class="text-foreground">{{ renderedWelcomePreview }}</span>
      </div>
    </div>

    <WidgetTranslateModal
      v-model:open="translateModalOpen"
      :field="translateField"
      :source-locale="translateSourceLocale"
      :source-text="translateSourceText"
      :default-locale="defaultLocale"
      :available-locales="enabledLocales.map(l => l.code)"
      @apply="onApplyTranslations"
    />
  </fieldset>
</template>
