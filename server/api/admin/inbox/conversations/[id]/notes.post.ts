import { inboxRoute, parseInbox } from '../../../../../lib/inbox/http'
import { noteInput } from '../../../../../../shared/inbox/schemas'
import { addInternalNote } from '../../../../../lib/inbox/service'

export default inboxRoute(async ({ event, runtime, orgId, userId, id }) => {
  const result = await addInternalNote(runtime, id, orgId, userId, parseInbox(noteInput, await readBody(event)))
  setResponseStatus(event, result.replayed ? 200 : 201)
  return result
})
