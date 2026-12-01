import { inboxRoute, parseInbox } from '../../../../lib/inbox/http'
import { batchActionInput } from '../../../../../shared/inbox/schemas'
import { batchStaffCommand } from '../../../../lib/inbox/service'

export default inboxRoute(async ({ event, runtime, orgId, userId, canModerate }) =>
  batchStaffCommand(runtime, orgId, userId, parseInbox(batchActionInput, await readBody(event)), { canModerate }),
)
