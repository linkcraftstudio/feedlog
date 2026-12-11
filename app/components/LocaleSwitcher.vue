<script setup lang="ts">
import { isSupportedLocale, type LocaleCode } from '#layers/feedlog/shared/constants/locales'
import { PORTAL_LOCALE_COOKIE } from '#layers/feedlog/shared/utils/portal-locale'

// Standalone language switcher (top-bar icon), sits next to ThemeSwitcher.
// Portal exposes all 12 UI locales; Dashboard narrows to the organization's supportedLocales.
const { locale, locales, setLocale } = useI18n()
const route = useRoute()
const portal = usePortalOrg()
const { data: session } = useAuthSession()
const localeCookie = useCookie<string | null>(PORTAL_LOCALE_COOKIE, {
  path: '/',
  maxAge: 60 * 60 * 24 * 365,
  sameSite: 'lax',
})

const isDashboard = computed(() => route.path.includes('/dashboard'))

const visibleLocales = computed(() => {
  const all = locales.value.map(item => (typeof item === 'string' ? { code: item, name: item } : item))
  if (!isDashboard.value) return all
  const supported = portal.value.multilingual.supportedLocales
  if (!supported.length) return all
  const allowed = new Set<string>(supported)
  const filtered = all.filter(item => allowed.has(item.code))
  return filtered.length ? filtered : all
})

const savedLocale = useState<LocaleCode | null>('profile-locale', () => null)

async function switchLocale(code: string) {
  if (!isSupportedLocale(code)) return
  if (session.value?.user && route.path.includes('/dashboard')) {
    await useApiFetch('/api/me/preferences', { method: 'PATCH', body: { locale: code }, retry: 0 })
    savedLocale.value = code
  } else if (session.value?.user) {
    void useApiFetch('/api/me/locale', { method: 'PUT', body: { locale: code }, retry: 0 }).catch(() => {})
  }
  localeCookie.value = code
  await setLocale(code)
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        :aria-label="$t('a11y.language')"
        class="w-9 h-9 flex items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors focus:outline-none"
      >
        <Icon name="lucide:globe" size="18" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-44 max-h-80 overflow-y-auto">
      <DropdownMenuItem
        v-for="l in visibleLocales"
        :key="l.code"
        data-fdl-action="locale_switch"
        :data-fdl-source="isDashboard ? 'dashboard' : 'portal'"
        class="cursor-pointer"
        @click="switchLocale(l.code)"
      >
        <span class="flex-1">{{ l.name ?? l.code }}</span>
        <Icon v-if="locale === l.code" name="lucide:check" size="14" class="text-primary" />
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
