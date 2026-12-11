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
  position: number
  postCount: number
  createdAt: string
  translation?: BoardTranslation | null
}
