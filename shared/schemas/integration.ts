import { z } from 'zod'

export const slackNotifyEventsSchema = z.object({
  feedbackNewPost: z.boolean(),
  changelogPublished: z.boolean(),
}).strict()

export const updateSlackSettingsSchema = z.object({
  aiReplyEnabled: z.boolean().optional(),
  fbShortcutEnabled: z.boolean().optional(),
  fbDefaultBoardId: z.string().uuid().nullable().optional(),
  fbDoneLoopEnabled: z.boolean().optional(),
  feedbackNotifyChannelIds: z.array(z.string().min(1).max(64)).max(50).optional(),
  changelogNotifyChannelIds: z.array(z.string().min(1).max(64)).max(50).optional(),
  notifyEvents: slackNotifyEventsSchema.partial().optional(),
}).strict()

export const slackChannelActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add'),
    channelId: z.string().min(1).max(64),
    channelName: z.string().min(1).max(128).optional(),
    channelType: z.enum(['public', 'private', 'shared_external']).optional(),
    triggerMode: z.enum(['all', 'mention']).default('all'),
  }).strict(),
  z.object({
    action: z.literal('update'),
    channelId: z.string().min(1).max(64),
    triggerMode: z.enum(['all', 'mention']).optional(),
    enabled: z.boolean().optional(),
  }).strict(),
  z.object({
    action: z.literal('remove'),
    channelId: z.string().min(1).max(64),
  }).strict(),
  z.object({
    action: z.literal('recheck'),
    channelId: z.string().min(1).max(64),
  }).strict(),
])

export const inboxFeedbackDraftSchema = z.object({
  itemId: z.string().min(1).max(100),
}).strict()

export const inboxFeedbackLinkSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('create'),
    itemId: z.string().min(1).max(100),
    boardId: z.string().uuid().nullable().optional(),
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().max(10000).default(''),
  }).strict(),
  z.object({
    mode: z.literal('existing'),
    itemId: z.string().min(1).max(100),
    postId: z.string().uuid(),
  }).strict(),
])

export type UpdateSlackSettingsInput = z.infer<typeof updateSlackSettingsSchema>
export type SlackChannelActionInput = z.infer<typeof slackChannelActionSchema>
export type InboxFeedbackDraftInput = z.infer<typeof inboxFeedbackDraftSchema>
export type InboxFeedbackLinkInput = z.infer<typeof inboxFeedbackLinkSchema>
