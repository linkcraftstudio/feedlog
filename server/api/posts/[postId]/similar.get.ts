import { isActiveTeamRole } from '#layers/feedlog/shared/utils/feedback-visibility'

// GET /api/posts/:postId/similar — Similar posts by stored embedding (for post detail + merge dialog default)
//
// Team members see every similar post (the UI explains which ones can't merge);
// a signed-in visitor sees public posts plus their own private ones; nobody
// else sees private posts.
export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const postId = getRouterParam(event, 'postId')!
  const query = getQuery(event)
  const limit = Math.min(Math.max(Number(query.limit) || 3, 1), 10)

  const userId = session?.user?.id
  const role = await getOrgMemberRole(session, orgId)
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const data = await searchSimilarByPostId(postId, {
    orgId,
    limit,
    userId,
    viewer: { userId, role },
    visibilityScope: isActiveTeamRole(role)
      ? { mode: 'all' }
      : userId ? { mode: 'author_or_public', authorId: userId } : { mode: 'public' },
  })
  return { data }
})
