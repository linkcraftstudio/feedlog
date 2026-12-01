// The roadmap's Completed column shows the most recently completed requests
// first. post.status_changed_at holds the time of the last status change.

export function statusChangeFields(current: string, next: string | undefined, now = new Date()): { statusChangedAt?: Date } {
  return next !== undefined && next !== current ? { statusChangedAt: now } : {}
}

export function roadmapColumnSort(status: string): 'statusChanged' | 'createdAt' {
  return status === 'done' ? 'statusChanged' : 'createdAt'
}
