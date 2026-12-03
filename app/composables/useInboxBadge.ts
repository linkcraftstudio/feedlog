import type { InboxSummary } from '#layers/feedlog/shared/inbox/types'

interface OrgBadgeSummary {
  mineOpenCount: number
  unassignedOpenCount: number
  unreadMentionCount: number
  unreadMentionConversationIds: string[]
}

export function useInboxBadge() {
  const org = useOrgContext()
  const activity = useState<Record<string, Record<string, number>>>('inbox-open-activity', () => ({}))
  const summary = useState<Record<string, OrgBadgeSummary>>('inbox-queue-summary', () => ({}))
  const positions = useState<Record<string, Record<string, number>>>('inbox-local-read-positions', () => ({}))
  const revisions = useState<Record<string, number>>('inbox-summary-revisions', () => ({}))
  const storageKey = (orgId: string) => `feedlog:inbox:read:${orgId}`

  function loadPositions(orgId: string, raw?: string | null) {
    if (!import.meta.client) return
    try {
      const saved: unknown = JSON.parse(raw === undefined ? localStorage.getItem(storageKey(orgId)) ?? '{}' : raw ?? '{}')
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
      const next = { ...positions.value[orgId] }
      for (const [id, seq] of Object.entries(saved)) {
        if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) next[id] = Math.max(next[id] ?? 0, seq)
      }
      positions.value[orgId] = next
    } catch {
      /* Unavailable or invalid storage falls back to this page's memory. */
    }
  }

  function isUnread(id: string) {
    const orgId = org.value.orgId
    return (activity.value[orgId]?.[id] ?? 0) > (positions.value[orgId]?.[id] ?? 0)
  }

  const currentSummary = computed<OrgBadgeSummary>(() =>
    summary.value[org.value.orgId] ?? {
      mineOpenCount: 0,
      unassignedOpenCount: 0,
      unreadMentionCount: 0,
      unreadMentionConversationIds: [],
    },
  )

  const mineOpenCount = computed(() => currentSummary.value.mineOpenCount)
  const unassignedOpenCount = computed(() => currentSummary.value.unassignedOpenCount)
  const unreadMentionCount = computed(() => currentSummary.value.unreadMentionCount)

  function hasUnreadMention(id: string) {
    return currentSummary.value.unreadMentionConversationIds.includes(id)
  }

  // Deduplicated count of (my unread open ∪ unassigned unread open ∪ conversations with unread @mentions).
  const count = computed(() => {
    const ids = new Set<string>()
    for (const id of Object.keys(activity.value[org.value.orgId] ?? {})) {
      if (isUnread(id)) ids.add(id)
    }
    for (const id of currentSummary.value.unreadMentionConversationIds) {
      ids.add(id)
    }
    return ids.size
  })

  function markRead(id: string, observedSeq: number) {
    if (!Number.isSafeInteger(observedSeq) || observedSeq <= 0) return
    const orgId = org.value.orgId
    loadPositions(orgId)
    if (observedSeq <= (positions.value[orgId]?.[id] ?? 0)) return
    positions.value[orgId] = { ...positions.value[orgId], [id]: observedSeq }
    try {
      localStorage.setItem(storageKey(orgId), JSON.stringify(positions.value[orgId]))
    } catch {
      /* The read position still applies until this page is refreshed. */
    }
  }

  function markMentionReadLocal(conversationId: string) {
    const orgId = org.value.orgId
    const cur = summary.value[orgId]
    if (!cur || !cur.unreadMentionConversationIds.includes(conversationId)) return
    summary.value[orgId] = {
      ...cur,
      unreadMentionConversationIds: cur.unreadMentionConversationIds.filter((id) => id !== conversationId),
      unreadMentionCount: Math.max(0, cur.unreadMentionCount - 1),
    }
  }

  async function refresh() {
    const orgId = org.value.orgId
    loadPositions(orgId)
    const revision = (revisions.value[orgId] ?? 0) + 1
    revisions.value[orgId] = revision
    try {
      const result = await useApiFetch<InboxSummary>('/api/admin/inbox/summary')
      if (revisions.value[orgId] === revision) {
        activity.value[orgId] = Object.fromEntries(result.openConversations.map((row) => [row.id, row.attentionSeq]))
        summary.value[orgId] = {
          mineOpenCount: result.mineOpenCount ?? 0,
          unassignedOpenCount: result.unassignedOpenCount ?? 0,
          unreadMentionCount: result.unreadMentionCount ?? 0,
          unreadMentionConversationIds: result.unreadMentionConversationIds ?? [],
        }
      }
    } catch {
      /* Navigation remains available if polling fails. */
    }
  }

  function onStorage(event: StorageEvent) {
    if (event.key === storageKey(org.value.orgId)) loadPositions(org.value.orgId, event.newValue)
  }

  onMounted(() => {
    loadPositions(org.value.orgId)
    window.addEventListener('storage', onStorage)
  })
  onBeforeUnmount(() => window.removeEventListener('storage', onStorage))

  return {
    count,
    mineOpenCount,
    unassignedOpenCount,
    unreadMentionCount,
    hasUnreadMention,
    refresh,
    isUnread,
    markRead,
    markMentionReadLocal,
  }
}
