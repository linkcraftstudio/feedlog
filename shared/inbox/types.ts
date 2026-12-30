import type { Content, Item } from '../agent/content'
import type { InboxStatus } from './state'

export type InboxQueue = 'mine' | 'mentions' | 'unassigned' | 'all'
export type InboxSort = 'activity_desc' | 'waiting_asc' | 'started_desc' | 'priority_desc'

export interface InboxAssignee {
  id: string
  name: string | null
  image: string | null
}

export interface InboxMember extends InboxAssignee {
  role: 'owner' | 'manager' | 'contributor'
}

export interface InboxConversation {
  id: string
  channel?: 'widget' | 'slack' | string
  slackChannelName?: string | null
  slackWorkspaceName?: string | null
  title: string | null
  previewText: string | null
  status: InboxStatus
  takeoverPending?: boolean
  priority: 'normal' | 'high'
  stateDueAt: string | null
  lastMessageAt: string
  staffActivityAt: string
  waitingSince: string | null
  lastSeq: number
  customerLocale?: string | null
  latestItemId?: string | null
  translatedPreview?: string | null
  translatedPreviewLocale?: string | null
  assignee: InboxAssignee | null
  hasUnreadMention?: boolean
}

export interface InboxCustomer {
  id: string
  name: string | null
  image: string | null
  isAnonymous: boolean
  email?: string | null
  contactEmail?: string | null
}

export interface InboxItemTranslation {
  locale: string
  sourceLocale: string | null
  translatedParts: Content['parts']
  updatedAt: string
}

export interface InboxMessage extends Item {
  author: { id: string; name: string | null; image: string | null; isAnonymous: boolean } | null
  translation?: InboxItemTranslation | null
}

export interface InboxDetail {
  conversation: InboxConversation
  customer: InboxCustomer
  items: InboxMessage[]
  nextBeforeSeq: number | null
  nextAfterSeq: number
  hasMore: boolean
  emails: Record<string, EmailResult>
}

export interface EmailResult {
  deliveryMode?: 'auto' | 'immediate'
  status: 'pending' | 'skipped' | 'accepted' | 'failed' | 'unavailable'
  canRetry: boolean
}

export interface InboxCommandResult {
  requestId: string
  replayed: boolean
  item: { id: string; seq: number; createdAt: string }
  conversation: InboxConversation
  email?: EmailResult | null
  slackDelivery?: { status: 'sent' | 'failed'; error?: string } | null
}

export interface InboxNoteResult {
  requestId: string
  replayed: boolean
  item: InboxMessage
  conversation: InboxConversation
}

export interface InboxMentionItem {
  mentionId: string
  itemId: string
  itemSeq: number
  readAt: string | null
  createdAt: string
  noteText: string
  author: InboxAssignee
  conversation: {
    id: string
    title: string | null
    status: InboxStatus
    priority: 'normal' | 'high'
    assignee: InboxAssignee | null
  }
  customer: InboxCustomer
}

export interface InboxSummary {
  openCount: number
  mineOpenCount: number
  unassignedOpenCount: number
  unreadMentionCount: number
  unreadMentionConversationIds: string[]
  openConversations: { id: string; attentionSeq: number }[]
}

export interface InboxBatchResult {
  requestId: string
  replayed: boolean
  updatedIds: string[]
  skippedIds: string[]
  updatedCount: number
  skippedCount: number
}
