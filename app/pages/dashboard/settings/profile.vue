<script setup lang="ts">
import { SUPPORTED_LOCALES, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { PORTAL_LOCALE_COOKIE } from '#layers/feedlog/shared/utils/portal-locale'
import type { MemberPreferenceResponse } from '#layers/feedlog/shared/schemas/member-preference'

definePageMeta({ layout: 'dashboard', middleware: 'admin' })

const { data: session } = useAuthSession()
const { open: openLogin } = useLoginModal()
const portal = usePortalOrg()
const route = useRoute()
const isSsoSession = computed(() => !!(session.value as { session?: { ssoOrgId?: string | null } } | null)?.session?.ssoOrgId)
const hasPassword = ref<boolean | null>(null)
const { t, setLocale } = useI18n()
const localeCookie = useCookie<string | null>(PORTAL_LOCALE_COOKIE, {
  path: '/',
  maxAge: 60 * 60 * 24 * 365,
  sameSite: 'lax',
})

const WORKSPACE_DEFAULT_VALUE = '__workspace_default__'

const ctx = useOrgContext()
const isMember = computed(() => !!session.value?.user && !!ctx.value.role)
const prefLoaded = ref(false)
const savedLocale = useState<LocaleCode | null>('profile-locale', () => null)
const selectedValue = ref<string>(WORKSPACE_DEFAULT_VALUE)
const langSaving = ref(false)
const langStatus = ref<'idle' | 'saved' | 'error'>('idle')
let savedTimer: ReturnType<typeof setTimeout> | undefined

const defaultLocaleName = computed(
  () => SUPPORTED_LOCALES.find(l => l.code === portal.value.multilingual.defaultLocale)?.name ?? portal.value.multilingual.defaultLocale,
)

const selectedLocaleLabel = computed(() => {
  if (selectedValue.value === WORKSPACE_DEFAULT_VALUE) {
    return t('settings.personal.workingLanguageDefault', { lang: defaultLocaleName.value })
  }
  return SUPPORTED_LOCALES.find(l => l.code === selectedValue.value)?.name ?? selectedValue.value
})

async function loadLocalePreference() {
  if (!isMember.value || !import.meta.client) return
  try {
    const res = await useApiFetch<MemberPreferenceResponse>('/api/me/preferences', { retry: 0, timeout: 10000 })
    savedLocale.value = res.locale
    selectedValue.value = res.locale ?? WORKSPACE_DEFAULT_VALUE
    prefLoaded.value = true
  } catch {
    prefLoaded.value = false
    langStatus.value = 'error'
  }
}

watch([() => ctx.value.orgId, isMember], ([, member]) => {
  if (member && import.meta.client) void loadLocalePreference()
}, { immediate: true })

watch(savedLocale, (next, previous) => {
  if (selectedValue.value === (previous ?? WORKSPACE_DEFAULT_VALUE)) {
    selectedValue.value = next ?? WORKSPACE_DEFAULT_VALUE
  }
})

const effectiveSavedValue = computed<string>(
  () => savedLocale.value ?? WORKSPACE_DEFAULT_VALUE,
)
const langDirty = computed(() => prefLoaded.value && selectedValue.value !== effectiveSavedValue.value)

function resetLanguage() {
  selectedValue.value = effectiveSavedValue.value
  langStatus.value = 'idle'
}

async function saveLanguage() {
  if (!langDirty.value || langSaving.value) return
  langSaving.value = true
  langStatus.value = 'idle'
  clearTimeout(savedTimer)
  try {
    const targetValue = selectedValue.value === WORKSPACE_DEFAULT_VALUE ? null : selectedValue.value as LocaleCode
    const res = await useApiFetch<MemberPreferenceResponse>('/api/me/preferences', {
      method: 'PATCH',
      body: { locale: targetValue },
      retry: 0,
      timeout: 10000,
    })
    const effective = res.locale ?? portal.value.multilingual.defaultLocale
    savedLocale.value = res.locale
    selectedValue.value = res.locale ?? WORKSPACE_DEFAULT_VALUE
    localeCookie.value = effective
    await setLocale(effective as never)
    if (res.locale === null) {
      void useApiFetch('/api/me/locale', { method: 'PUT', body: { locale: effective }, retry: 0 }).catch(() => {})
    }
    langStatus.value = 'saved'
    savedTimer = setTimeout(() => { langStatus.value = 'idle' }, 2500)
  } catch {
    langStatus.value = 'error'
  } finally {
    langSaving.value = false
  }
}

function revealAccountCard() {
  if (!['#edit-profile', '#change-password', '#language'].includes(route.hash)) return
  const card = document.getElementById(route.hash.slice(1))
  card?.scrollIntoView({ block: 'start' })
  card?.focus({ preventScroll: true })
}

onMounted(revealAccountCard)
watch(() => route.hash, revealAccountCard, { flush: 'post' })
useHead({ title: () => t('settings.personal.profile') })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header class="dashboard-panel-page-header">
      <div>
        <h2 class="font-heading text-lg font-bold">{{ $t('settings.personal.profile') }}</h2>
        <p class="text-xs text-muted-foreground">{{ $t('settings.personal.profileDesc') }}</p>
      </div>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="dashboard-panel-container dashboard-panel-stack">
        <section id="edit-profile" class="dashboard-panel overflow-hidden" tabindex="-1" aria-labelledby="edit-profile-heading">
          <div class="dashboard-panel-header border-b border-border">
            <h3 id="edit-profile-heading" class="font-heading text-sm font-bold">{{ $t('auth.profile.title') }}</h3>
            <p class="mt-0.5 text-xs text-muted-foreground">{{ $t('auth.profile.subtitle') }}</p>
          </div>
          <AccountProfileForm v-if="!isSsoSession" card />
          <div v-else class="dashboard-panel-body space-y-4">
            <p class="text-sm text-muted-foreground">{{ $t('auth.localAuthRequired', { org: portal.name }) }}</p>
            <Button variant="outline" @click="openLogin(LOCAL_AUTH_REASON)">{{ $t('common.signIn') }}</Button>
          </div>
        </section>

        <section v-if="isMember" id="language" class="dashboard-panel overflow-hidden" tabindex="-1" aria-labelledby="profile-language-heading">
          <div class="dashboard-panel-header border-b border-border">
            <h3 id="profile-language-heading" class="font-heading text-sm font-bold">{{ $t('settings.personal.workingLanguage') }}</h3>
            <p class="mt-0.5 text-xs text-muted-foreground">{{ $t('settings.personal.workingLanguageDesc') }}</p>
          </div>
          <div class="dashboard-panel-body">
            <div class="space-y-2">
              <label class="text-sm font-medium" for="inbox-language">{{ $t('settings.personal.workingLanguage') }}</label>
              <Select
                :model-value="selectedValue"
                :disabled="!prefLoaded || langSaving"
                @update:model-value="selectedValue = String($event)"
              >
                <SelectTrigger id="inbox-language" class="w-full">
                  <span class="truncate">{{ selectedLocaleLabel }}</span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem :value="WORKSPACE_DEFAULT_VALUE">
                    {{ $t('settings.personal.workingLanguageDefault', { lang: defaultLocaleName }) }}
                  </SelectItem>
                  <div class="my-1 h-px bg-border" />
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
          </div>
          <div class="dashboard-panel-footer border-t border-border bg-muted/30 flex items-center justify-end gap-3">
            <p aria-live="polite" class="text-xs flex items-center gap-1.5 mr-auto" :class="langStatus === 'error' ? 'text-destructive' : 'text-muted-foreground'">
              <template v-if="langStatus === 'error'">
                <Icon name="lucide:alert-circle" size="13" class="shrink-0" />
                {{ $t('settings.personal.saveError') }}
              </template>
              <template v-else-if="langStatus === 'saved'">
                <Icon name="lucide:check" size="13" />
                {{ $t('settings.personal.saved') }}
              </template>
              <template v-else-if="langDirty">{{ $t('settings.unsavedChanges') }}</template>
            </p>
            <Button
              v-if="langDirty"
              type="button"
              variant="outline"
              :disabled="langSaving"
              @click="resetLanguage"
            >
              {{ $t('settings.reset') }}
            </Button>
            <Button
              type="button"
              data-fdl-action="locale_switch"
              data-fdl-source="profile"
              :disabled="!langDirty || langSaving"
              @click="saveLanguage"
            >
              {{ langSaving ? $t('settings.saving') : $t('settings.saveChanges') }}
            </Button>
          </div>
        </section>

        <section id="change-password" class="dashboard-panel overflow-hidden" tabindex="-1" aria-labelledby="change-password-heading">
          <div class="dashboard-panel-header border-b border-border">
            <h3 id="change-password-heading" class="font-heading text-sm font-bold">
              {{ $t(hasPassword === false && !isSsoSession ? 'auth.changePassword.setTitle' : 'auth.changePassword.title') }}
            </h3>
            <p class="mt-0.5 text-xs text-muted-foreground">
              {{ $t(hasPassword === false && !isSsoSession ? 'auth.changePassword.setSubtitle' : 'auth.changePassword.subtitle') }}
            </p>
          </div>
          <AccountPasswordForm v-if="!isSsoSession" v-model:has-password="hasPassword" card />
          <div v-else class="dashboard-panel-body space-y-4">
            <p class="text-sm text-muted-foreground">{{ $t('auth.localAuthRequired', { org: portal.name }) }}</p>
            <Button variant="outline" @click="openLogin(LOCAL_AUTH_REASON)">{{ $t('common.signIn') }}</Button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
