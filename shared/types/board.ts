import type { FeedbackVisibility } from '../utils/feedback-visibility'

export interface BoardTranslation {
  locale: string
  sourceLocale: string | null
  name?: string
  description?: string | null
}

// Board list item
export interface BoardItem {
  id: string
  name: string
  description: string | null
  defaultVisibility: FeedbackVisibility
  position: number
  postCount: number
  createdAt: string
  translation?: BoardTranslation | null
}
