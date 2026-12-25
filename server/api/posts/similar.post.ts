import { z } from 'zod/v4'
import { isActiveTeamRole } from '#layers/feedlog/shared/utils/feedback-visibility'

const schema = z.object({
  title: z.string().trim().min(1),
  content: z.string().trim().optional(),
  limit: z.number().int().min(1).max(20).optional(),
})

// POST /api/posts/similar — Search similar posts by input text (for submit modal + merge dialog)
//
// Session optional, like every other read of this content: the submit modal
// searches while the reporter types, and a guest identity is only minted once
// they press submit — so this runs with nobody attached for the whole time the
// form is being filled in. Anonymous callers see public posts only; a signed-in
// visitor also sees their own private posts (to spot their own duplicates);
// active team members see everything so the merge dialog can list any target.
export default defineEventHandler(async (event) => {
  const session = await getUserSession(event)
  const orgId = event.context.orgId!
  const body = await readValidatedBody(event, schema.parse)

  const text = body.content
    ? body.title + '\n' + body.content
    : body.title

  const userId = session?.user.id
  const role = await getOrgMemberRole(session, orgId)
  // Results differ per viewer: never share.
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const data = await searchSimilarByText(text, {
    orgId,
    limit: body.limit ?? 3,
    userId,
    visibilityScope: isActiveTeamRole(role)
      ? { mode: 'all' }
      : userId ? { mode: 'author_or_public', authorId: userId } : { mode: 'public' },
  })
  return { data }
})
