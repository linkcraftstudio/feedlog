import { inboxRoute } from '../../../lib/inbox/http'
import { listInboxMembers } from '../../../lib/inbox/queries'

export default inboxRoute(({ runtime, orgId }) => listInboxMembers(runtime, orgId))
