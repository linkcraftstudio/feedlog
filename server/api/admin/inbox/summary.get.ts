import { inboxRoute } from '../../../lib/inbox/http'
import { inboxSummary } from '../../../lib/inbox/unread'

export default inboxRoute(({ runtime, orgId, userId }) => inboxSummary(runtime, orgId, userId))
