import { getLocaleMeta, isSupportedLocale } from '#layers/feedlog/shared/constants/locales'

export function usePublishedLocaleLinks(locales: () => string[] | undefined, path: () => string) {
  const origin = useRequestURL().origin
  const localePath = useLocalePath()
  useHead(() => ({
    link: (locales() ?? []).filter(isSupportedLocale).map(code => ({
      rel: 'alternate',
      hreflang: getLocaleMeta(code).language,
      href: new URL(localePath(path(), code), origin).href,
    })),
  }))
}
