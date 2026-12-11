import { z } from 'zod/v4'
import { HELP_ARTICLE_STATUSES, HELP_COLLECTION_ICONS } from '../constants/help'
import { SUPPORTED_LOCALE_CODES } from '../constants/locales'

const helpArticleContentSchema = z.string().refine(content => content.trim().length > 0, 'Content is required')
const localeCodeSchema = z.enum(SUPPORTED_LOCALE_CODES)

export const localizedCollectionEntrySchema = z.object({
  name: z.string().trim().max(100).optional(),
  description: z.string().trim().max(200).nullable().optional(),
})

export const helpCollectionLocalesSchema = z.record(z.string(), localizedCollectionEntrySchema)

export const createHelpCollectionSchema = z.object({
  name: z.string().trim().min(1, 'Give the collection a name').max(100, 'Name must be 100 characters or less'),
  description: z.string().trim().max(200, 'Description must be 200 characters or less').nullable().optional(),
  locales: helpCollectionLocalesSchema.optional(),
  icon: z.enum(HELP_COLLECTION_ICONS),
  visible: z.boolean().default(true),
})

export const updateHelpCollectionSchema = z.object({
  aiEnabled: z.boolean().optional(),
  name: z.string().trim().min(1, 'Give the collection a name').max(100, 'Name must be 100 characters or less').optional(),
  description: z.string().trim().max(200, 'Description must be 200 characters or less').nullable().optional(),
  locales: helpCollectionLocalesSchema.optional(),
  icon: z.enum(HELP_COLLECTION_ICONS).optional(),
  visible: z.boolean().optional(),
})

export const reorderHelpCollectionSchema = z.object({
  ids: z.array(z.uuid()).min(1, 'IDs are required'),
})

export const helpArticleLocaleDraftSchema = z.object({
  title: z.string().trim().max(200, 'Title must be 200 characters or less').default(''),
  description: z.string().trim().max(300, 'Description must be 300 characters or less').nullable().optional(),
  content: z.string().default(''),
})

export const helpArticleLocalesMapSchema = z.partialRecord(localeCodeSchema, helpArticleLocaleDraftSchema)

export const createHelpArticleSchema = z.object({
  collectionId: z.uuid(),
  title: z.string().trim().min(1, 'Title is required').max(200, 'Title must be 200 characters or less'),
  description: z.string().trim().max(300, 'Description must be 300 characters or less').nullable().optional(),
  content: helpArticleContentSchema,
  locales: helpArticleLocalesMapSchema.optional(),
  publish: z.boolean().default(false),
  aiEnabled: z.boolean().default(true),
})

export const updateHelpArticleSchema = z.object({
  collectionId: z.uuid().optional(),
  title: z.string().trim().min(1, 'Title is required').max(200, 'Title must be 200 characters or less').optional(),
  description: z.string().trim().max(300, 'Description must be 300 characters or less').nullable().optional(),
  content: helpArticleContentSchema.optional(),
  locales: helpArticleLocalesMapSchema.optional(),
  publish: z.boolean().optional(),
  status: z.enum(HELP_ARTICLE_STATUSES).optional(),
  aiEnabled: z.boolean().optional(),
})

export const reorderHelpArticleSchema = z.object({
  collectionId: z.uuid(),
  ids: z.array(z.uuid()).min(1, 'IDs are required'),
})

export const bulkHelpArticleSchema = z.object({
  ids: z.array(z.uuid()).min(1, 'IDs are required'),
})

export const bulkHelpAiVisibilitySchema = bulkHelpArticleSchema.extend({ aiEnabled: z.boolean() })
