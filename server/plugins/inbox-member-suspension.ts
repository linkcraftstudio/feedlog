// Releases active Inbox assignments whenever members lose access due to seat
// suspension (whether triggered via the Members API or deployment seat limits).
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('feedlog:member:after-suspend', async ({ orgId, userIds, event }) => {
    const unique = [...new Set(userIds)].filter(Boolean)
    if (!unique.length) return
    try {
      const [{ withHelpPool }, { releaseMemberInboxAssignments }] = await Promise.all([
        import('../lib/help-search/runtime'),
        import('../lib/inbox/service'),
      ])
      await withHelpPool(event, async (pool) => {
        for (const userId of unique) {
          await releaseMemberInboxAssignments(pool, orgId, userId, 'member_suspended')
        }
      })
    } catch {
      console.warn('[inbox] Failed to release assignments for suspended members', { orgId, userIds: unique })
    }
  })
})
