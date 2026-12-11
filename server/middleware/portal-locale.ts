import { resolveMultilingual } from '../../shared/utils/multilingual'
import {
  isPortalLocalePath,
  PORTAL_LOCALE_COOKIE,
  resolvePortalLocaleRedirect,
  stripPortalLocalePrefix,
} from '../../shared/utils/portal-locale'
import { getOrgInfo } from '../utils/org-cache'

export default defineEventHandler(async (event) => {
  if (event.method !== 'GET' && event.method !== 'HEAD') return

  const url = getRequestURL(event)
  const { path } = stripPortalLocalePrefix(url.pathname)
  if (!isPortalLocalePath(path)) return

  const slug = event.context.orgSlug
  if (!slug) return

  let orgInfo: Awaited<ReturnType<typeof getOrgInfo>>
  try {
    orgInfo = await getOrgInfo(slug)
  } catch {
    return
  }
  if (!orgInfo) return

  const target = resolvePortalLocaleRedirect({
    pathname: url.pathname,
    config: resolveMultilingual(orgInfo.metadata),
    cookieLocale: getCookie(event, PORTAL_LOCALE_COOKIE),
    acceptLanguage: getHeader(event, 'accept-language'),
  })

  if (!target) return

  setResponseHeader(event, 'Vary', 'Accept-Language, Cookie')
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return sendRedirect(event, `${target}${url.search}`, 302)
})
