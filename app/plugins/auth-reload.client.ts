import { claimPendingGuestToken } from '../composables/useGuestSession'

// Per-user state (vote highlight, subscription) sits in refs a soft session
// refresh won't rebuild — hard-reload on account switch so it can't leak.
//
// A pending guest token is claimed BEFORE reloading, so a guest-authored private
// post is already owned by the real account when the reloaded SSR request asks
// for it (otherwise that request answers 404).
export default defineNuxtPlugin(() => {
  if (/\/widget\/embed\/?$/.test(window.location.pathname)) return
  const { data: session } = useAuthSession()

  // undefined: session not loaded yet; null: signed out; string: user id.
  const sessionKey = () => session.value === undefined ? undefined : (session.value?.user?.id ?? null)
  // The last loaded identity. Kept apart from the watcher's `prev` so a cleared
  // payload (undefined) in between does not look like a fresh page load.
  let known: string | null | undefined

  watch(sessionKey, async (id) => {
    if (id === undefined) return
    const isAnonymous = Boolean(session.value?.user?.isAnonymous)
    const prev = known
    known = id

    // First identity seen on this page load is the baseline, not a switch. Only
    // claim here — this also covers SSR error pages, where the default layout
    // (and its own claim) never mounts — and reload only if ownership moved.
    if (prev === undefined) {
      if (id && !isAnonymous) await claimPendingGuestToken({ reloadOnMove: true })
      return
    }
    // The first guest identity belongs to the current draft, not an account switch.
    if (!prev && isAnonymous) return
    if (!id || id === prev) return

    if (!isAnonymous && await claimPendingGuestToken({ reloadOnMove: false })) {
      // Content moved: bypass the reload throttle so the page re-renders as owner.
      reloadNuxtApp({ force: true })
      return
    }
    reloadNuxtApp()
  }, { immediate: true })
})
