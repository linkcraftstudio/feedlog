<script setup lang="ts">
import { SUPPORTED_LOCALES, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import type { OrgMetadataInput } from '#layers/feedlog/shared/utils/branding'
import { resolveMultilingual } from '#layers/feedlog/shared/utils/multilingual'
import { toast } from 'vue-sonner'

interface OrgRow {
  id: string
  metadata: OrgMetadataInput
}

const props = defineProps<{
  org: OrgRow
  isOwner: boolean
}>()

const emit = defineEmits<{
  saved: [config: ReturnType<typeof resolveMultilingual>]
}>()

const { t } = useI18n()
const portal = usePortalOrg()

const defaultLocale = ref<LocaleCode>('en')
const supportedLocales = ref<LocaleCode[]>(['en', 'zh'])
const saving = ref(false)
const error = ref<string | null>(null)

function hydrate() {
  const ml = resolveMultilingual(props.org.metadata)
  defaultLocale.value = ml.defaultLocale
  supportedLocales.value = [...ml.supportedLocales]
  error.value = null
}

watch(() => props.org, hydrate, { immediate: true })

const savedState = computed(() => resolveMultilingual(props.org.metadata))
const dirty = computed(() => {
  if (defaultLocale.value !== savedState.value.defaultLocale) return true
  const a = [...supportedLocales.value].sort().join(',')
  const b = [...savedState.value.supportedLocales].sort().join(',')
  return a !== b
})
const canSave = computed(() => props.isOwner && dirty.value && !saving.value)

function onDefaultLocaleChange(value: string) {
  const next = value as LocaleCode
  defaultLocale.value = next
  if (!supportedLocales.value.includes(next)) {
    supportedLocales.value = [next, ...supportedLocales.value]
  }
}

const defaultLocaleName = computed(
  () => SUPPORTED_LOCALES.find(l => l.code === defaultLocale.value)?.name ?? defaultLocale.value,
)

function setLocaleEnabled(code: LocaleCode, checked: boolean) {
  if (!props.isOwner || code === defaultLocale.value) return
  if (checked) {
    if (!supportedLocales.value.includes(code)) {
      supportedLocales.value = [...supportedLocales.value, code]
    }
  } else {
    supportedLocales.value = supportedLocales.value.filter(c => c !== code)
  }
}

const allLocalesEnabled = computed(() => supportedLocales.value.length === SUPPORTED_LOCALES.length)

function toggleAllLocales() {
  if (!props.isOwner) return
  supportedLocales.value = allLocalesEnabled.value ? [defaultLocale.value] : SUPPORTED_LOCALES.map(l => l.code)
}

async function save() {
  if (!canSave.value) return
  saving.value = true
  error.value = null
  try {
    const result = await useApiFetch<{ multilingual: ReturnType<typeof resolveMultilingual> }>('/api/admin/settings/multilingual', {
      method: 'PATCH',
      body: {
        multilingual: { defaultLocale: defaultLocale.value, supportedLocales: supportedLocales.value },
      },
    })
    portal.value = { ...portal.value, multilingual: result.multilingual }
    toast.success(t('settings.languages.saved'))
    emit('saved', result.multilingual)
  } catch {
    error.value = t('settings.languages.saveFailed')
    toast.error(error.value)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="dashboard-panel overflow-hidden">
    <div class="dashboard-panel-header border-b border-border">
      <h3 class="font-heading font-bold text-sm">{{ $t('settings.languages.localesSection') }}</h3>
      <p class="text-xs text-muted-foreground mt-0.5">{{ $t('settings.languages.localesDesc') }}</p>
    </div>

    <div class="dashboard-panel-body space-y-6">
      <div class="space-y-2">
        <label class="text-sm font-medium text-foreground" for="default-fallback-locale">
          {{ $t('settings.languages.defaultLocaleLabel') }}
        </label>
        <Select
          :model-value="defaultLocale"
          :disabled="!isOwner"
          @update:model-value="onDefaultLocaleChange(String($event))"
        >
          <SelectTrigger id="default-fallback-locale" class="w-full">
            <span class="truncate">{{ defaultLocaleName }}</span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="loc in SUPPORTED_LOCALES"
              :key="loc.code"
              :value="loc.code"
            >
              <span class="inline-flex items-center gap-2">
                <span>{{ loc.name }}</span>
                <span v-if="loc.englishName !== loc.name" class="text-xs text-muted-foreground group-focus:text-accent-foreground/80 group-data-[highlighted]:text-accent-foreground/80">{{ loc.englishName }}</span>
              </span>
            </SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div>
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <label class="text-sm font-medium text-foreground">
            {{ $t('settings.languages.enabledLocalesLabel', { count: supportedLocales.length }) }}
          </label>
          <Button
            v-if="isOwner"
            type="button"
            variant="outline"
            size="sm"
            :disabled="saving"
            @click="toggleAllLocales"
          >
            {{ allLocalesEnabled ? $t('multilingual.sync.deselectAll') : $t('settings.languages.enableAll') }}
          </Button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          <label
            v-for="loc in SUPPORTED_LOCALES"
            :key="loc.code"
            class="flex items-center gap-3 px-3.5 py-2.5 rounded-lg border transition-colors"
            :class="[
              supportedLocales.includes(loc.code) ? 'border-primary/40 bg-primary/5' : 'border-border bg-background hover:bg-muted/30',
              !isOwner || loc.code === defaultLocale ? 'opacity-80 cursor-default' : 'cursor-pointer',
            ]"
          >
            <input
              type="checkbox"
              :checked="supportedLocales.includes(loc.code)"
              :disabled="!isOwner || loc.code === defaultLocale"
              class="size-4 shrink-0 accent-primary cursor-pointer disabled:cursor-default"
              @change="setLocaleEnabled(loc.code, ($event.target as HTMLInputElement).checked)"
            >
            <div class="min-w-0 flex-1">
              <div class="text-xs font-semibold text-foreground truncate">{{ loc.name }}</div>
              <div class="text-[11px] text-muted-foreground truncate">{{ loc.englishName }}</div>
            </div>
            <span
              v-if="loc.code === defaultLocale"
              class="shrink-0 px-1.5 py-0.5 rounded bg-primary/15 text-primary text-[10px] font-bold"
            >
              {{ $t('settings.languages.defaultBadge') }}
            </span>
          </label>
        </div>
      </div>
    </div>

    <div class="dashboard-panel-footer border-t border-border bg-muted/30 flex items-center justify-end gap-3">
      <p v-if="error" class="text-xs text-red-600 flex items-center gap-1.5 min-w-0 truncate mr-auto">
        <Icon name="lucide:alert-circle" size="13" class="shrink-0" />
        {{ error }}
      </p>
      <button
        v-if="dirty"
        :disabled="saving"
        class="h-9 px-4 rounded-lg border border-border bg-background text-xs font-semibold hover:bg-secondary disabled:opacity-40 transition-colors cursor-pointer"
        @click="hydrate"
      >
        {{ $t('settings.reset') }}
      </button>
      <button
        :disabled="!canSave"
        class="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-heading font-bold hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-all cursor-pointer"
        @click="save"
      >
        {{ saving ? $t('settings.saving') : $t('settings.saveChanges') }}
      </button>
    </div>
  </section>
</template>
