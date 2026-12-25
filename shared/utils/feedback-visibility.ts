export const FEEDBACK_VISIBILITIES = ['public', 'private'] as const
export type FeedbackVisibility = typeof FEEDBACK_VISIBILITIES[number]

export function isFeedbackVisibility(value: unknown): value is FeedbackVisibility {
  return typeof value === 'string' && (FEEDBACK_VISIBILITIES as readonly string[]).includes(value)
}

// Roles that may read private feedback. Shared so the server gate and the
// client's "team member" UI can never disagree.
export const ACTIVE_TEAM_ROLES = ['owner', 'manager', 'contributor'] as const

// A member may hold several roles stored comma-separated ("manager,contributor").
export function isActiveTeamRole(role?: string | null): boolean {
  if (typeof role !== 'string') return false
  return role.split(',').some(part => (ACTIVE_TEAM_ROLES as readonly string[]).includes(part.trim()))
}

export type MergeBlockReason = 'crossVisibility' | 'differentAuthor'

interface MergeSide {
  visibility?: string | null
  authorId?: string | null
}

// Why two feedback posts may not merge, or null when they may. Public and
// private never mix; private only merges within one author's own posts, since a
// primary's thread shows each merged child's content. Server and UI share it.
export function mergeBlockReason(source: MergeSide, target: MergeSide): MergeBlockReason | null {
  const sourceVisibility = source.visibility === 'private' ? 'private' : 'public'
  const targetVisibility = target.visibility === 'private' ? 'private' : 'public'
  if (sourceVisibility !== targetVisibility) return 'crossVisibility'
  if (sourceVisibility === 'private' && source.authorId !== target.authorId) return 'differentAuthor'
  return null
}
