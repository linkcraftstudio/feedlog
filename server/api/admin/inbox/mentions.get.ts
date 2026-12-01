import { inboxRoute, parseInbox } from '../../../lib/inbox/http'
import { mentionsInput } from '../../../../shared/inbox/schemas'
import { listMentions } from '../../../lib/inbox/queries'

export default inboxRoute(({ event, runtime, orgId, userId }) =>
  listMentions(runtime, orgId, userId, parseInbox(mentionsInput, getQuery(event))),
)
