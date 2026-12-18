export {
  LONG_MARKDOWN_CHUNK_CHARS,
  runWithConcurrency,
  splitMarkdownChunks,
} from './chunk'
export { protectMarkdown, restoreMarkdown, type ProtectedText, type ProtectMarkdownOptions, type RestoredText } from './protect'
export {
  fillStaticSamplePostTranslations,
  resolveStaticSampleTranslation,
  type StaticSampleTranslationResult,
} from './sample-static'
export { Singleflight } from './singleflight'
export {
  TranslationError,
  detectTextLanguage,
  isTranslationConfigured,
  resolveTranslationConfig,
  translateFields,
  type TranslateFieldsInput,
  type TranslateFieldsResult,
  type TranslationConfig,
} from './client'
export {
  computeTranslationHash,
  isBotUserAgent,
  portalWelcomeEntityId,
  readCachedTranslations,
  translateText,
  translateWithCache,
  type CacheableTranslationItem,
  type CachedTranslationEntry,
  type TranslateTextOptions,
  type TranslationCacheDb,
} from './service'
