import { z } from 'zod'
import { customerContent } from '../agent/content'
import { inboxStatus } from './state'

const validTimeZone = z
  .string()
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value })
      return true
    } catch {
      return false
    }
  })

const command = {
  requestId: z.uuid(),
  expectedLastSeq: z.number().int().nonnegative().safe().optional(),
}

export const replyInput = z
  .object({
    ...command,
    content: customerContent,
    notifyByEmail: z.boolean().optional(),
    translationCache: z.object({
      locale: z.string().min(2).max(16),
      sourceLocale: z.string().min(2).max(16).optional(),
      text: z.string().min(1).max(4000),
    }).optional(),
  })
  .strict()

export const actionInput = z.discriminatedUnion('action', [
  z.object({ ...command, action: z.literal('takeover') }).strict(),
  z.object({ ...command, action: z.literal('close') }).strict(),
  z.object({ ...command, action: z.literal('resume') }).strict(),
  z
    .object({
      ...command,
      action: z.literal('snooze'),
      wakeAt: z.iso.datetime(),
      timeZone: validTimeZone,
    })
    .strict(),
  z.object({ ...command, action: z.literal('set_priority'), priority: z.enum(['normal', 'high']) }).strict(),
  z
    .object({
      ...command,
      action: z.literal('assign'),
      assigneeUserId: z.string().min(1).max(100).nullable(),
      expectedAssigneeUserId: z.string().min(1).max(100).nullable().optional(),
    })
    .strict(),
  z.object({ ...command, action: z.literal('takeover_assignee') }).strict(),
])

export type StaffCommand = z.infer<typeof actionInput> | (z.infer<typeof replyInput> & { action: 'reply' })

export const noteInput = z
  .object({
    requestId: z.uuid(),
    text: z
      .string()
      .min(1)
      .max(4000)
      .refine((value) => !!value.trim()),
    mentionUserIds: z.array(z.string().min(1).max(100)).max(50).default([]),
  })
  .strict()

export const rewriteAction = z.enum(['improve', 'expand', 'shorten'])
export type RewriteAction = z.infer<typeof rewriteAction>

export const rewriteInput = z
  .object({
    action: rewriteAction,
    text: z
      .string()
      .max(4000)
      .refine((value) => value.trim().length > 0),
    workingLocale: z.string().min(2).max(16).optional(),
  })
  .strict()

export type RewriteInput = z.infer<typeof rewriteInput>

export const batchActionInput = z.discriminatedUnion('action', [
  z
    .object({
      requestId: z.uuid(),
      conversationIds: z.array(z.uuid()).min(1).max(50),
      action: z.literal('assign'),
      assigneeUserId: z.string().min(1).max(100).nullable(),
    })
    .strict(),
  z
    .object({
      requestId: z.uuid(),
      conversationIds: z.array(z.uuid()).min(1).max(50),
      action: z.literal('snooze'),
      wakeAt: z.iso.datetime(),
      timeZone: validTimeZone,
    })
    .strict(),
  z
    .object({
      requestId: z.uuid(),
      conversationIds: z.array(z.uuid()).min(1).max(50),
      action: z.literal('close'),
    })
    .strict(),
])

export type BatchActionInput = z.infer<typeof batchActionInput>

const booleanQueryFlag = z
  .union([z.boolean(), z.enum(['1', '0', 'true', 'false'])])
  .transform(v => v === true || v === 'true' || v === '1')
  .optional()

export const pageInput = z
  .object({
    beforeSeq: z.coerce.number().int().positive().safe().optional(),
    afterSeq: z.coerce.number().int().nonnegative().safe().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    locale: z.string().min(2).max(16).optional(),
    translate: booleanQueryFlag,
    itemIds: z.string().max(2019).optional(),
  })
  .refine((input) => input.beforeSeq === undefined || input.afterSeq === undefined)

export const listInput = z.object({
  queue: z.enum(['mine', 'unassigned', 'all']).optional(),
  status: z.union([inboxStatus, z.literal('all')]).default('open'),
  channel: z.enum(['all', 'widget', 'slack']).default('all'),
  assignee: z.string().min(1).max(100).default('anyone'),
  priority: z.enum(['all', 'normal', 'high']).default('all'),
  q: z.string().trim().max(200).default(''),
  sort: z.enum(['newest', 'oldest', 'activity_desc', 'waiting_asc', 'started_desc', 'priority_desc']).optional(),
  cursor: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  locale: z.string().min(2).max(16).optional(),
  translate: booleanQueryFlag,
  ids: z.string().max(1500).optional(),
})

export const mentionsInput = z.object({
  filter: z.enum(['all', 'unread']).default('all'),
  cursor: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  locale: z.string().min(2).max(16).optional(),
})
