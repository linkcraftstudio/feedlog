import { contentTransaction } from '../../../services/content-context'
import { setFeedbackVote } from '../../../services/feedback'

export default defineEventHandler(async event => {
  const { session, orgId } = await requireAuthInOrg(event)
  await assertGuestMay(event, session, 'allowVote')
  event.waitUntil(syncUserLocale(session.user.id, resolveRequestLocale(event)))
  return contentTransaction(event, orgId, session.user.id, context => setFeedbackVote(context, getRouterParam(event, 'postId')!, true))
})
