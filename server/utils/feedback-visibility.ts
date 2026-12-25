import { and, eq, ne, sql } from 'drizzle-orm'
import { createError } from 'h3'
import { member, postSubscription } from '../db/schemas'
import type { ContentDatabase } from '../services/content-context'
import type { FeedbackVisibility } from '../../shared/utils/feedback-visibility'
import { isActiveTeamRole } from '../../shared/utils/feedback-visibility'

export interface FeedbackViewer {
  userId?: string | null
  role?: string | null
}

export function canViewFeedback(
  record: { visibility: string; authorId: string },
  viewer: FeedbackViewer,
): boolean {
  if (record.visibility !== 'private') return true
  if (isActiveTeamRole(viewer.role)) return true
  if (viewer.userId && record.authorId === viewer.userId) return true
  return false
}

// Callers pass the exact error their own "does not exist" branch throws, so a
// hidden private post and a missing one are indistinguishable to the client.
export function assertCanViewFeedback(
  record: { visibility: string; authorId: string },
  viewer: FeedbackViewer,
  notFound: () => Error = () => createError({ statusCode: 404, message: 'Feedback not found', data: { code: 'NOT_FOUND' } }),
): void {
  if (!canViewFeedback(record, viewer)) throw notFound()
}

export async function cleanupNonAuthorSubscriptions(
  db: Pick<ContentDatabase, 'delete'>,
  orgId: string,
  postId: string,
  authorId: string,
): Promise<void> {
  await db.delete(postSubscription).where(
    and(
      eq(postSubscription.postId, postId),
      ne(postSubscription.userId, authorId),
      sql`NOT EXISTS (
        SELECT 1 FROM ${member} m
        WHERE m.user_id = ${postSubscription.userId}
          AND m.organization_id = ${orgId}
          AND m.suspended_at IS NULL
      )`,
    ),
  )
}

export function normalizeFeedbackVisibility(value: unknown): FeedbackVisibility {
  return value === 'private' ? 'private' : 'public'
}
