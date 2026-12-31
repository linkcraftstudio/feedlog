import { Agent, type MastraDBMessage } from '@mastra/core/agent'
import { MessageHistory } from '@mastra/core/processors'
import { createTool } from '@mastra/core/tools'
import { toAISdkStream } from '@mastra/ai-sdk'
import type { Pool } from 'pg'
import { uuidv7 } from 'uuidv7'
import { z } from 'zod'
import { contentSchema, type Content, type Part } from '../../../shared/agent/content'
import { addTokenUsage, type RunTokenUsage } from '../../../shared/agent/usage'
import { CONVERSATION_RETENTION_DEFAULT_DAYS } from '../../../shared/constants/conversation'
import { HANDOFF_NOTICES, handoffReason, type HandoffReason } from '../../../shared/inbox/state'
import { resolveMultilingual } from '../../../shared/utils/multilingual'
import { resolvePortalModules } from '../../../shared/utils/portal-modules'
import { normalizeSlackSettings, type integrationConnection, type SlackConnectionSettings } from '../../db/schemas'
import { readWebSourcePage } from '../../services/web-source'
import { aiPauseCode } from '../../utils/ai-reply-check'
import { buildPostLink } from '../../utils/post-link-builder'
import { historyProcessor } from '../agent/agent'
import {
  citationSourcesInput,
  keepVerifiedHelpReferences,
  loadCitationCandidates,
  removeUnverifiedAnswerLinks,
  verifyHelpCitations,
  type CitationSources,
} from '../agent/citation-evidence'
import {
  createAgentModel,
  resolveAgentApiMode,
  resolveAgentMaxSteps,
  resolveAgentReasoningEffort,
} from '../agent/config'
import { withDependencyTimeout } from '../agent/dependency-timeout'
import { handoffCustomerNoticeInput } from '../agent/handoff-notice'
import { listHelpCatalog } from '../agent/help-catalog'
import { knowledgeBaseSearchInput, searchKnowledgeBase } from '../agent/knowledge-search'
import { loadAgentPromptContext } from '../agent/prompts/context'
import { renderAgentSystemPrompt, type AgentPromptContext } from '../agent/prompts/system'
import { watchRun } from '../agent/run-monitor'
import { appendItem, transaction, type Actor, type AgentRuntime } from '../agent/runtime'
import { collectConversationReply } from '../agent/stream'
import { handoff, type InboxRuntime } from '../inbox/service'
import { replyCloseDelayMs, syncConversationTask, syncRunTask } from '../inbox/tasks'
import { slackApi } from './slack-client'

export const SLACK_AI_ALLOWED_TOOL_NAMES = [
  'search_knowledge_base',
  'read_help_article',
  'read_web_page',
  'list_help_articles',
  'cite_knowledge_sources',
  'handoff_to_human',
] as const

export interface SlackAiPosterFn {
  (botToken: string, payload: Record<string, unknown>): Promise<{ ok: boolean; ts?: string; error?: string }>
}

export interface SlackAiReactionFn {
  (method: 'reactions.add' | 'reactions.remove', botToken: string, payload: { channel: string; timestamp: string; name: string }): Promise<void>
}

export interface SlackAiCustomGeneratorContext {
  toolNames: string[]
  tools: Record<string, unknown>
  systemPrompt: string
  historyMessages: Array<{ role: 'user' | 'assistant'; text: string }>
  question: string
  triggerHandoff: (input: { reason: HandoffReason; rule_id?: string; customer_notice: string }) => Promise<unknown>
  addPublicReference: (ref: { article_id: string; slug: string; title: string; url?: string }) => void
}

export interface SlackAiCustomGeneratorResult {
  text?: string
  handedOff?: boolean
}

export interface SlackAiRunnerOptions {
  slackPoster?: SlackAiPosterFn
  slackReactionFn?: SlackAiReactionFn
  customGenerator?: (ctx: SlackAiCustomGeneratorContext) => Promise<SlackAiCustomGeneratorResult>
}

export interface RunSlackAiReplyInput {
  runtime: Pick<AgentRuntime, 'pool'> & Partial<Pick<AgentRuntime, 'memory' | 'memoryStore' | 'publishInboxEvent'>>
  conn: typeof integrationConnection.$inferSelect
  botToken: string
  conversationId: string
  runId: string
  triggerItemId: string
  triggerSeq: number
  customerUserId: string
  channelId: string
  threadTs: string
  messageTs: string
  questionText: string
  requestOrigin?: string
}

export function extractSlackAiQuestion(
  rawText: string,
  botUserId?: string | null,
  eventType?: string,
): { mentionsBot: boolean; question: string } {
  const hasExplicitTag = Boolean(botUserId && rawText.includes(`<@${botUserId}>`))
  const mentionsBot = hasExplicitTag || (!botUserId && eventType === 'app_mention')
  if (!mentionsBot) return { mentionsBot: false, question: '' }
  const withoutMention = botUserId
    ? rawText.replaceAll(`<@${botUserId}>`, ' ')
    : rawText.replace(/^<@[A-Z0-9]+>\s*/i, ' ')
  const question = withoutMention.replace(/^[\s,:;—–-]+/, '').trim()
  return { mentionsBot: true, question }
}

const SLACK_BOUNDARY_NEEDS_SPACE_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF\w]/u
const TABLE_DIVIDER_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/

function escapeSlackMrkdwnText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeSlackLinkLabel(label: string): string {
  return escapeSlackMrkdwnText(label).replace(/\|/g, '｜')
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function convertMarkdownTables(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const headerLine = lines[i] ?? ''
    const dividerLine = lines[i + 1] ?? ''
    if (headerLine.includes('|') && TABLE_DIVIDER_RE.test(dividerLine.trim())) {
      const headers = splitTableRow(headerLine)
      i += 2
      const rowLines: string[] = []
      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (!rowLine.trim() || !rowLine.includes('|')) break
        const cells = splitTableRow(rowLine)
        if (cells.length >= 2) {
          const first = cells[0] || ''
          if (headers.length === 2) {
            const second = cells[1] || ''
            rowLines.push(first ? `• **${first}**: ${second}` : `• ${second}`)
          } else {
            const details = cells
              .slice(1)
              .map((val, idx) => {
                if (!val) return ''
                const h = headers[idx + 1]
                return h ? `${h}: ${val}` : val
              })
              .filter(Boolean)
              .join(' · ')
            rowLines.push(first && details ? `• **${first}** — ${details}` : `• ${first || details}`)
          }
        }
        i += 1
      }
      out.push(...rowLines)
      continue
    }
    out.push(headerLine)
    i += 1
  }
  return out.join('\n')
}

function formatSlackDelimitedSpan(
  source: string,
  offset: number,
  matchLen: number,
  delimiter: '*' | '_' | '~',
  inner: string,
): string {
  const body = inner.trim()
  if (!body) return ''
  const prevChar = offset > 0 ? source[offset - 1] : ''
  const nextChar = offset + matchLen < source.length ? source[offset + matchLen] : ''
  const padLeft = prevChar && SLACK_BOUNDARY_NEEDS_SPACE_RE.test(prevChar) ? ' ' : ''
  const padRight = nextChar && SLACK_BOUNDARY_NEEDS_SPACE_RE.test(nextChar) ? ' ' : ''
  return `${padLeft}${delimiter}${body}${delimiter}${padRight}`
}

export function markdownToSlackMrkdwn(markdown: string): string {
  const codeTokens: string[] = []
  const linkTokens: string[] = []
  const boldTokens: string[] = []

  const stash = (bucket: string[], prefix: string, value: string): string => {
    const idx = bucket.push(value) - 1
    return `\uE000${prefix}_${idx}\uE001`
  }

  let text = markdown.replace(/\r\n?/g, '\n')

  // 1. Protect fenced code blocks (stripping language tags Slack displays as code text) and inline code spans
  text = text.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, body: string) =>
    stash(codeTokens, 'CODE', `\`\`\`\n${body}\`\`\``))
  text = text.replace(/```([\s\S]*?)```/g, m => stash(codeTokens, 'CODE', m))
  text = text.replace(/`[^`\n]+`/g, m => stash(codeTokens, 'CODE', m))

  // 2. Convert Markdown tables into Slack-friendly bullet lines before escaping pipes/formatting
  text = convertMarkdownTables(text)

  // 3. Protect Markdown images (![alt](url)), links ([label](url)), and existing Slack tokens (<@U...>, <#C...>, <https://...>)
  text = text.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s<>)]+)\)/g, (_m, alt: string, url: string) => {
    const cleanAlt = alt.trim()
    return stash(linkTokens, 'LINK', cleanAlt ? `<${url}|${escapeSlackLinkLabel(cleanAlt)}>` : `<${url}>`)
  })
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s<>)]+)\)/g, (_m, label: string, url: string) =>
    stash(linkTokens, 'LINK', `<${url}|${escapeSlackLinkLabel(label.trim())}>`))
  text = text.replace(/<(?:[@#!][^>\n]+|https?:\/\/[^>\n]+)>/g, m => stash(linkTokens, 'LINK', m))

  // 4. Escape raw &, <, > in prose while preserving line-start Markdown blockquotes (> ...)
  text = escapeSlackMrkdwnText(text).replace(/^((?:&gt;)+)(\s+)/gm, (_m, arrows: string, ws: string) =>
    `${arrows.replace(/&gt;/g, '>')}${ws}`)

  // 5. Horizontal rules, unordered list markers (* item -> • item), and headings (stripping nested bold)
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')
  text = text.replace(/^([ \t]*)\*\s+(?=\S)/gm, '$1• ')
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_m, heading: string) => {
    const clean = heading.replace(/\*\*|__/g, '').trim()
    return clean ? `**${clean}**` : ''
  })

  // 6. Inline formatting in collision-free order: bold -> strikethrough -> italic -> restore
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, (m, inner: string, offset: number, src: string) =>
    stash(boldTokens, 'BOLD', formatSlackDelimitedSpan(src, offset, m.length, '*', inner)))
  text = text.replace(/(?<!\w)__([^\s_](?:[^_\n]*?[^\s_])?)__(?!\w)/g, (m, inner: string, offset: number, src: string) =>
    stash(boldTokens, 'BOLD', formatSlackDelimitedSpan(src, offset, m.length, '*', inner)))
  text = text.replace(/~~([^~\n]+?)~~/g, (m, inner: string, offset: number, src: string) =>
    formatSlackDelimitedSpan(src, offset, m.length, '~', inner))
  text = text.replace(/(?<![\w*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\w*])/g, (m, inner: string, offset: number, src: string) =>
    formatSlackDelimitedSpan(src, offset, m.length, '_', inner))

  // 7. Restore tokens (bold -> links -> code) and collapse excess blank lines
  text = text.replace(/\uE000BOLD_(\d+)\uE001/g, (_m, i: string) => boldTokens[Number(i)] ?? '')
  text = text.replace(/\uE000LINK_(\d+)\uE001/g, (_m, i: string) => linkTokens[Number(i)] ?? '')
  text = text.replace(/\uE000CODE_(\d+)\uE001/g, (_m, i: string) => codeTokens[Number(i)] ?? '')
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

function isZhLocale(locale?: string | null, questionText?: string): boolean {
  if (questionText && /[\u4E00-\u9FFF]/.test(questionText)) return true
  return locale === 'zh' || locale === 'zh-TW'
}

function localizedFallbackNotice(zh: boolean): string {
  return zh
    ? '你的问题已转交人工支持团队，你可以继续在此线程补充更多细节或截图。'
    : HANDOFF_NOTICES.handoff
}

function localizedFooter(zh: boolean): string {
  return zh
    ? '_追问或需要人工协助，请继续 @FeedLog_'
    : '_Follow up or ask for a teammate with @FeedLog_'
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g,
]

export function redactSensitivePatterns(text: string): string {
  let out = text
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  return out
}

function sanitizeSpeakerName(rawName: string | null | undefined): string | null {
  const name = rawName?.trim()
  if (!name || name.includes('@')) return null
  return name.slice(0, 60)
}

interface SlackThreadRow {
  id: string
  conversation_id: string
  seq: string | number
  author_type: 'customer' | 'agent' | 'staff'
  content: Content
  created_at: Date
  speaker_name: string | null
}

/**
 * Single-thread multi-speaker context reader with zero PII:
 * - Scoped strictly to (conversation_id, org_id) and seq <= maxSeq.
 * - Excludes internal_note, system events, and uncompleted agent runs.
 * - Never queries or passes email, user_id, or metadata.contact.
 */
export async function readSlackThreadContext(
  pool: Pick<Pool, 'query'>,
  orgId: string,
  conversationId: string,
  maxSeq: number,
  resourceId: string,
): Promise<{ history: MastraDBMessage[]; plainHistory: Array<{ role: 'user' | 'assistant'; text: string }>; customerTexts: string[] }> {
  const { rows } = await pool.query<SlackThreadRow>(
    `SELECT i.id, i.conversation_id, i.seq, i.author_type, i.content, i.created_at, u.name AS speaker_name
     FROM conversation_item i
     JOIN conversation c ON c.id = i.conversation_id
     LEFT JOIN agent_run r ON r.id = i.agent_run_id AND r.conversation_id = i.conversation_id
     LEFT JOIN "user" u ON u.id = i.author_user_id
     WHERE c.id = $1
       AND c.org_id = $2
       AND i.seq <= $3
       AND i.author_type IN ('customer', 'staff', 'agent')
       AND (i.author_type <> 'agent' OR r.status = 'completed')
     ORDER BY i.seq DESC
     LIMIT 40`,
    [conversationId, orgId, maxSeq],
  )

  const ordered = [...rows].reverse()
  const history: MastraDBMessage[] = []
  const plainHistory: Array<{ role: 'user' | 'assistant'; text: string }> = []
  const customerTexts: string[] = []

  for (const row of ordered) {
    const raw = row.content.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map(p => p.text.trim())
      .filter(Boolean)
      .join('\n\n')
    if (!raw) continue

    const speaker = row.author_type === 'customer' ? sanitizeSpeakerName(row.speaker_name) : null
    const text = speaker ? `[${speaker}]: ${raw}` : raw
    const role = row.author_type === 'customer' ? 'user' as const : 'assistant' as const
    if (row.author_type === 'customer') customerTexts.push(raw)

    plainHistory.push({ role, text })
    history.push({
      id: `${row.conversation_id}:${String(row.seq).padStart(12, '0')}:${row.id}`,
      threadId: row.conversation_id,
      resourceId,
      role,
      createdAt: new Date(row.created_at),
      content: {
        format: 2 as const,
        parts: [{ type: 'text' as const, text }],
        metadata: { feedlogItemId: row.id },
      },
    })
  }

  return { history, plainHistory, customerTexts }
}

export function createSlackKnowledgeTools(params: {
  runtime: InboxRuntime
  orgId: string
  conversationId: string
  runId: string
  publicOrigin: string
  signal: AbortSignal
  promptContext: AgentPromptContext
  beforeHandoff?: () => void
  onHandoff: (noticeText?: string) => void
}) {
  const { runtime, orgId, conversationId, runId, publicOrigin, signal, promptContext, beforeHandoff, onHandoff } = params
  const { pool } = runtime
  const cards: Part[] = []
  const references = new Map<string, { sourceType: 'help_article' | 'web_page'; article_id: string; slug: string; title: string; locale?: string; customer_visible: boolean; url?: string }>()
  const evidence = new Map<string, string>()
  let handedOff = false
  let selectedCitations: CitationSources = []
  let selectedEvidence = new Map<string, { content: string; title: string }>()
  const referenceKey = (sourceType: string, id: string) => `${sourceType}:${id}`

  async function transfer(input: { reason: HandoffReason; rule_id?: string; customer_notice: string }) {
    if (handedOff) return { handoff: true, status: 'open', stop: true }
    const rule = input.reason === 'support_rule'
      ? promptContext.supportRules.find(r => r.id === input.rule_id)
      : undefined
    if (input.reason === 'support_rule' && !rule) {
      return { error: 'Choose a matching configured support rule ID, or use the appropriate other handoff reason.' }
    }
    if (input.reason !== 'support_rule' && input.rule_id) {
      return { error: 'rule_id is only valid for support_rule.' }
    }
    beforeHandoff?.()
    const saved = await handoff(
      runtime,
      conversationId,
      orgId,
      runId,
      input.reason,
      true,
      rule,
      [],
      publicOrigin,
      input.customer_notice,
    )
    if (!saved) throw new Error('Handoff was not completed')
    handedOff = true
    onHandoff(input.customer_notice)
    return { handoff: true, status: 'open', stop: true }
  }

  const allTools = {
    handoff_to_human: createTool({
      id: 'handoff_to_human',
      description: 'Transfer this Slack thread to human support and end AI handling. Never call in parallel with another tool.',
      inputSchema: z.object({
        reason: handoffReason,
        rule_id: z.string().min(1).optional(),
        customer_notice: handoffCustomerNoticeInput,
      }).strict(),
      execute: transfer,
    }),
    search_knowledge_base: createTool({
      id: 'search_knowledge_base',
      description: 'Search authorized Help Center articles and indexed websites. Pass 1–4 focused queries; returns ranked candidates with sourceType and id.',
      inputSchema: knowledgeBaseSearchInput,
      execute: async (input) => {
        signal.throwIfAborted()
        if (handedOff) return { skipped: true }
        return withDependencyTimeout(
          () => searchKnowledgeBase(pool, orgId, input, publicOrigin, undefined, signal, promptContext.preferredLocale),
          signal,
        )
      },
    }),
    read_help_article: createTool({
      id: 'read_help_article',
      description: 'Read the full body of an AI-enabled help article by article_id or shortId-slug. customer_visible indicates whether it can be cited publicly.',
      inputSchema: z.object({
        article_id: z.uuid().optional(),
        slug: z.string().min(1).max(200).optional(),
      }).refine(input => !!input.article_id !== !!input.slug, 'Provide either article_id or slug'),
      execute: async ({ article_id, slug }) => {
        signal.throwIfAborted()
        if (handedOff) return { skipped: true }
        const preferredLocale = promptContext.preferredLocale || null
        const { rows: [article] } = await pool.query(
          `SELECT a.id AS article_id, a.short_id, a.slug,
             coalesce(nullif(pref.published_title, ''), a.title) AS title,
             coalesce(nullif(pref.published_content, ''), a.content) AS content,
             (a.status='published' AND c.visible) AS published,
             o.metadata,
             CASE WHEN pref.article_id IS NOT NULL THEN $4 ELSE NULL END AS localized_locale
           FROM help_article a
           JOIN help_collection c ON c.id = a.collection_id
           JOIN organization o ON o.id = a.org_id
           LEFT JOIN help_article_locale pref ON pref.article_id = a.id AND pref.locale = $4 AND pref.status = 'published'
           WHERE (a.id::text = $1 OR a.short_id || '-' || a.slug = $2)
             AND a.org_id = $3 AND c.org_id = a.org_id AND a.ai_enabled AND c.ai_enabled`,
          [article_id ?? null, slug ?? null, orgId, preferredLocale],
        )
        if (!article) return { error: 'Article not accessible' }
        const route = `${article.short_id}-${article.slug}`
        const customer_visible = Boolean(article.published && resolvePortalModules(article.metadata).helpCenter)
        const resolvedLocale = article.localized_locale ?? promptContext.defaultLocale ?? undefined
        const pathPrefix = article.localized_locale && article.localized_locale !== 'en'
          ? `/${article.localized_locale}/help/${route}`
          : `/help/${route}`
        const articleUrl = customer_visible ? new URL(pathPrefix, publicOrigin).href : undefined
        const reference = {
          article_id: article.article_id as string,
          slug: route,
          title: article.title as string,
          ...(resolvedLocale ? { locale: resolvedLocale } : {}),
          ...(articleUrl ? { url: articleUrl } : {}),
          customer_visible,
        }
        evidence.set(referenceKey('help_article', reference.article_id), article.content as string)
        references.set(referenceKey('help_article', reference.article_id), { sourceType: 'help_article', ...reference })
        return {
          ...reference,
          sourceType: 'help_article',
          content: article.content,
          url: articleUrl ?? null,
        }
      },
    }),
    read_web_page: createTool({
      id: 'read_web_page',
      description: 'Read the full body of an indexed website page by id from search_knowledge_base.',
      inputSchema: z.object({ id: z.uuid() }),
      execute: async ({ id }) => {
        signal.throwIfAborted()
        if (handedOff) return { skipped: true }
        const page = await withDependencyTimeout(() => readWebSourcePage(pool, orgId, id, true), signal)
        evidence.set(referenceKey('web_page', id), page.content)
        references.set(referenceKey('web_page', id), {
          sourceType: 'web_page',
          article_id: id,
          slug: id,
          title: page.title,
          customer_visible: true,
          url: page.url,
        })
        return { id, sourceType: 'web_page', title: page.title, content: page.content, url: page.url }
      },
    }),
    list_help_articles: createTool({
      id: 'list_help_articles',
      description: 'Browse AI-enabled help article IDs, titles, descriptions, and collections.',
      inputSchema: z.object({
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(50),
      }).strict(),
      execute: async (input) => {
        signal.throwIfAborted()
        if (handedOff) return { skipped: true }
        return withDependencyTimeout(
          () => listHelpCatalog(pool, orgId, { ...input, preferredLocale: promptContext.preferredLocale }),
          signal,
        )
      },
    }),
    cite_knowledge_sources: createTool({
      id: 'cite_knowledge_sources',
      description: 'Attach 1–3 read, customer-visible sources (sourceType and id) as reference links for the final answer.',
      inputSchema: citationSourcesInput,
      execute: async (input) => {
        signal.throwIfAborted()
        if (handedOff) return { skipped: true }
        const { sources } = citationSourcesInput.parse(input)
        const unique = [...new Map(sources.map(s => [referenceKey(s.sourceType, s.id), s])).values()]
        const selected = unique.map(({ sourceType, id }) => {
          const ref = references.get(referenceKey(sourceType, id))
          if (!ref?.customer_visible) throw new Error('Only a read, customer-visible source of the matching type can be cited')
          return {
            article_id: ref.article_id,
            slug: ref.slug,
            title: ref.title,
            ...(ref.locale ? { locale: ref.locale } : {}),
            ...(ref.url ? { url: ref.url } : {}),
          }
        })
        const index = cards.findIndex(p => p.type === 'article_reference')
        const part = { type: 'article_reference' as const, articles: selected }
        if (index >= 0) cards[index] = part
        else cards.push(part)
        selectedCitations = unique
        selectedEvidence = new Map(unique.map((s) => {
          const key = referenceKey(s.sourceType, s.id)
          return [key, { content: evidence.get(key)!, title: references.get(key)!.title }]
        }))
        return { referenced: selected.length }
      },
    }),
  }

  const enabledTools = Object.fromEntries(Object.entries(allTools).filter(([name]) => {
    if (name === 'list_help_articles') return (promptContext.articleCatalog?.total ?? promptContext.articles.length) > 0
    if (['search_knowledge_base', 'read_help_article', 'read_web_page', 'cite_knowledge_sources'].includes(name)) {
      return promptContext.knowledgeEnabled
    }
    return true
  }))

  async function publicReferences() {
    if (!references.size) return []
    const { rows: [org] } = await pool.query('SELECT metadata FROM organization WHERE id=$1', [orgId])
    const { rows: visible } = await pool.query(
      `SELECT a.id FROM help_article a
       JOIN help_collection c ON c.id = a.collection_id AND c.org_id = a.org_id
       WHERE a.org_id = $1 AND a.ai_enabled AND c.ai_enabled AND a.status = 'published' AND c.visible`,
      [orgId],
    )
    const ids = new Set(resolvePortalModules(org?.metadata).helpCenter ? visible.map(a => a.id) : [])
    const websiteIds = [...references.values()].filter(r => r.sourceType === 'web_page').map(r => r.article_id)
    if (websiteIds.length) {
      const { rows } = await pool.query(
        `SELECT d.id FROM ai_training_web_page d
         JOIN ai_training_website s ON s.id = d.website_id AND s.org_id = d.org_id
         WHERE d.id = ANY($1::uuid[]) AND d.org_id = $2 AND d.indexed_at IS NOT NULL AND s.ai_enabled`,
        [websiteIds, orgId],
      )
      for (const page of rows) ids.add(page.id)
    }
    return [...references.values()].filter(r => ids.has(r.article_id))
  }

  async function sourceUrls() {
    const prefix = (slug: string) => promptContext.preferredLocale && promptContext.preferredLocale !== 'en'
      ? `/${promptContext.preferredLocale}/help/${slug}`
      : `/help/${slug}`
    return (await publicReferences()).map(ref => ref.sourceType === 'web_page'
      ? ref.url!
      : new URL(prefix(ref.slug), publicOrigin).href)
  }

  async function citationCandidates() {
    if (!selectedCitations.length) return []
    const visible = new Map((await publicReferences()).map(r => [referenceKey(r.sourceType, r.article_id), r]))
    const fresh = await loadCitationCandidates(pool, orgId, selectedCitations.map(s => s.id), publicOrigin, promptContext.preferredLocale)
    return selectedCitations.flatMap((source) => {
      const key = referenceKey(source.sourceType, source.id)
      const ref = visible.get(key)
      const snapshot = selectedEvidence.get(key)
      const current = fresh.find(c => c.id === source.id && c.sourceType === source.sourceType)
      if (!ref || !snapshot?.content || !current || current.title !== snapshot.title) return []
      const fullContent = source.sourceType === 'web_page' ? `${snapshot.content}\n\n[Original source](${ref.url})` : snapshot.content
      if (current.content !== fullContent) return []
      return [current]
    })
  }

  async function resultParts(): Promise<Part[]> {
    const ids = new Set((await publicReferences()).map(r => r.article_id))
    return cards.flatMap<Part>(part => part.type === 'article_reference'
      ? (part.articles.some(a => ids.has(a.article_id)) ? [{ ...part, articles: part.articles.filter(a => ids.has(a.article_id)) }] : [])
      : [])
  }

  function addPublicReference(ref: { article_id: string; slug: string; title: string; url?: string }) {
    references.set(referenceKey('help_article', ref.article_id), {
      sourceType: 'help_article',
      article_id: ref.article_id,
      slug: ref.slug,
      title: ref.title,
      customer_visible: true,
      url: ref.url,
    })
    const idx = cards.findIndex(p => p.type === 'article_reference')
    const existing = idx >= 0 && cards[idx]!.type === 'article_reference' ? cards[idx]!.articles : []
    const next = { type: 'article_reference' as const, articles: [...existing, ref] }
    if (idx >= 0) cards[idx] = next
    else cards.push(next)
  }

  return {
    tools: enabledTools,
    transfer,
    resultParts,
    sourceUrls,
    citationCandidates,
    addPublicReference,
    isHandedOff: () => handedOff,
  }
}

async function completeSlackAiRun(
  runtime: InboxRuntime,
  conversationId: string,
  orgId: string,
  connectionId: string,
  runId: string,
  replyId: string,
  content: Content,
  usage: RunTokenUsage | null,
): Promise<{ committed: boolean; lastSeq?: number }> {
  return transaction(runtime, async (client) => {
    const { rows: [connRow] } = await client.query<{ status: string; settings: SlackConnectionSettings | null }>(
      'SELECT status, settings FROM integration_connection WHERE id = $1 AND org_id = $2',
      [connectionId, orgId],
    )
    if (!connRow || connRow.status !== 'active' || !normalizeSlackSettings(connRow.settings).aiReplyEnabled) {
      await client.query(
        "UPDATE agent_run SET status = 'cancelled', finished_at = clock_timestamp() WHERE id = $1 AND status = 'running'",
        [runId],
      )
      await syncRunTask(client, runId)
      return { committed: false }
    }

    const { rows: [row] } = await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM conversation WHERE id = $1 AND org_id = $2 FOR UPDATE',
      [conversationId, orgId],
    )
    if (!row || row.status !== 'ai_handling') return { committed: false }
    const { rowCount } = await client.query(
      "SELECT id FROM agent_run WHERE id = $1 AND conversation_id = $2 AND status = 'running' AND deadline_at > clock_timestamp()",
      [runId, conversationId],
    )
    if (!rowCount) return { committed: false }

    const reply = await appendItem(client, {
      id: replyId,
      conversationId,
      author: 'agent',
      content,
      runId,
    })
    await client.query(
      'UPDATE conversation SET state_due_at = $2::timestamptz WHERE id = $1',
      [conversationId, new Date(new Date(reply.created_at).getTime() + replyCloseDelayMs())],
    )
    await client.query(
      "UPDATE agent_run SET status = 'completed', finished_at = clock_timestamp(), usage = $2 WHERE id = $1",
      [runId, usage ? JSON.stringify(usage) : null],
    )
    await syncConversationTask(client, conversationId)
    await syncRunTask(client, runId)
    return { committed: true, lastSeq: Number(reply.seq) }
  })
}

async function confidentialSlackFallback(
  runtime: InboxRuntime,
  input: RunSlackAiReplyInput,
  reason: 'ai_paused' | 'ai_error',
  detail: string | undefined,
  zh: boolean,
  postToSlack: (text: string) => Promise<{ ok: boolean; ts?: string }>,
) {
  // Never expose quota exhaustion or internal errors in Slack; transition to human Inbox (`open`) silently.
  const saved = await handoff(
    runtime,
    input.conversationId,
    input.conn.orgId,
    input.runId,
    reason,
    true,
    undefined,
    [],
    input.requestOrigin,
    undefined,
    detail,
  ).catch(() => null)

  if (!saved) {
    // Fallback if hasHumanSupport() returned false or run already expired
    await transaction(runtime, async (client) => {
      const { rows: [row] } = await client.query<{ status: string }>(
        'SELECT status FROM conversation WHERE id = $1 AND org_id = $2 FOR UPDATE',
        [input.conversationId, input.conn.orgId],
      )
      if (!row || row.status !== 'ai_handling') return
      await client.query(
        "UPDATE agent_run SET status = 'failed', error = $2, finished_at = clock_timestamp() WHERE id = $1 AND status = 'running'",
        [input.runId, detail || reason],
      )
      await client.query(
        `UPDATE conversation
         SET status = 'open', state_due_at = NULL, waiting_since = coalesce(waiting_since, clock_timestamp()),
             staff_activity_at = clock_timestamp(),
             metadata = CASE WHEN metadata ? 'slack'
               THEN jsonb_set(metadata, '{slack,humanHandled}', 'true'::jsonb, true)
               ELSE metadata END
         WHERE id = $1`,
        [input.conversationId],
      )
      await syncRunTask(client, input.runId)
      await syncConversationTask(client, input.conversationId)
    }).catch(() => {})
  }

  await postToSlack(localizedFallbackNotice(zh))
}

export async function runSlackAiReply(
  input: RunSlackAiReplyInput,
  options: SlackAiRunnerOptions = {},
): Promise<{ status: 'replied' | 'handed_off' | 'fallback' | 'cancelled' }> {
  const { runtime, conn, botToken, conversationId, runId, triggerItemId, triggerSeq, channelId, threadTs, messageTs, questionText } = input
  const { pool } = runtime

  const postToSlack = async (text: string): Promise<{ ok: boolean; ts?: string; error?: string }> => {
    const payload: Record<string, unknown> = {
      channel: channelId,
      thread_ts: threadTs,
      text,
      unfurl_links: false,
    }
    return options.slackPoster
      ? options.slackPoster(botToken, payload)
      : slackApi<{ ts?: string }>('chat.postMessage', botToken, payload)
  }

  // Best-effort :eyes: reaction — NEVER classify reaction errors as workspace auth errors
  const react = async (method: 'reactions.add' | 'reactions.remove') => {
    if (!messageTs) return
    try {
      if (options.slackReactionFn) {
        await options.slackReactionFn(method, botToken, { channel: channelId, timestamp: messageTs, name: 'eyes' })
      } else {
        await slackApi(method, botToken, { channel: channelId, timestamp: messageTs, name: 'eyes' })
      }
    } catch {
      // Non-fatal
    }
  }

  const { rows: [orgRow] } = await pool.query<{ slug: string; metadata: string | null }>(
    'SELECT slug, metadata FROM organization WHERE id = $1 LIMIT 1',
    [conn.orgId],
  )
  const orgSlug = orgRow?.slug || ''
  const defaultLocale = resolveMultilingual(orgRow?.metadata).defaultLocale
  const zh = isZhLocale(defaultLocale, questionText)
  const publicOrigin = (() => {
    try {
      return new URL(buildPostLink(orgSlug, '/', input.requestOrigin)).origin
    } catch {
      return input.requestOrigin || 'https://feedlog.app'
    }
  })()

  await react('reactions.add')
  const controller = new AbortController()
  const timeoutSignal = AbortSignal.timeout(85_000)
  const signal = AbortSignal.any([controller.signal, timeoutSignal])
  const stopWatching = watchRun(pool, runId, async () => {}, () => controller.abort())
  let handedOffByTool = false
  let handoffNoticeText: string | undefined
  let handoffNoticePosted = false

  const postHandoffNotice = async () => {
    if (handoffNoticePosted) return
    handoffNoticePosted = true
    const { rows: [liveConn] } = await pool.query<{ status: string }>(
      'SELECT status FROM integration_connection WHERE id = $1 AND org_id = $2',
      [conn.id, conn.orgId],
    )
    if (liveConn?.status === 'active') {
      await postToSlack(redactSensitivePatterns(handoffNoticeText?.trim() || localizedFallbackNotice(zh)))
    }
  }

  try {
    const aiConfigured = Boolean(options.customGenerator || (process.env.OPENAI_API_KEY && process.env.OPENAI_TEXT_MODEL))
    const pauseCode = await aiPauseCode({ orgId: conn.orgId, conversationId })
    if (!aiConfigured || pauseCode) {
      await confidentialSlackFallback(runtime, input, pauseCode ? 'ai_paused' : 'ai_error', pauseCode ?? 'ai_unavailable', zh, postToSlack)
      return { status: 'fallback' }
    }

    const resourceId = `${conn.orgId}:${conversationId}`
    if (runtime.memory && !await runtime.memory.getThreadById({ threadId: conversationId })) {
      await runtime.memory.createThread({ threadId: conversationId, resourceId, title: 'Slack thread' })
    }

    const threadCtx = await readSlackThreadContext(pool, conn.orgId, conversationId, triggerSeq - 1, resourceId)
    const syntheticActor: Actor = {
      session: {
        session: { id: `slack:${runId}`, userId: input.customerUserId },
        user: { id: input.customerUserId, isAnonymous: true },
        organizations: [],
      } as unknown as Actor['session'],
      orgId: conn.orgId,
      customerId: input.customerUserId,
      requestOrigin: publicOrigin,
      retentionDays: CONVERSATION_RETENTION_DEFAULT_DAYS,
    }

    const basePromptCtx = await loadAgentPromptContext(
      pool,
      syntheticActor,
      defaultLocale,
      [questionText, ...[...threadCtx.customerTexts].reverse()],
    )
    const promptContext: AgentPromptContext = {
      ...basePromptCtx,
      channel: 'slack',
      boards: [],
      feedback: { create: false, vote: false, subscribe: false, commentScope: 'own' },
    }
    const systemPrompt = `${renderAgentSystemPrompt(promptContext)}\n\nCurrent verified state: AI is handling this conversation. There is no confirmed human handoff in this round. Prior assistant claims are not proof of tool execution. Only a successful handoff_to_human tool result can confirm transfer; the application then displays the confirmation.`

    const bundle = createSlackKnowledgeTools({
      runtime,
      orgId: conn.orgId,
      conversationId,
      runId,
      publicOrigin,
      signal,
      promptContext,
      beforeHandoff: () => stopWatching(),
      onHandoff: (notice) => {
        handedOffByTool = true
        handoffNoticeText = notice
        stopWatching()
      },
    })

    let answerText = ''
    let usage: RunTokenUsage | null = null
    const replyId = uuidv7()

    if (options.customGenerator) {
      const gen = await options.customGenerator({
        toolNames: Object.keys(bundle.tools),
        tools: bundle.tools,
        systemPrompt,
        historyMessages: threadCtx.plainHistory,
        question: questionText,
        triggerHandoff: bundle.transfer,
        addPublicReference: bundle.addPublicReference,
      })
      answerText = (gen.text ?? '').trim()
    } else {
      const processor = historyProcessor(runId, threadCtx.history, triggerItemId)
      const triggerMsg: MastraDBMessage = {
        id: `${conversationId}:${String(triggerSeq).padStart(12, '0')}:${triggerItemId}`,
        threadId: conversationId,
        resourceId,
        role: 'user',
        createdAt: new Date(),
        content: {
          format: 2 as const,
          parts: [{ type: 'text' as const, text: questionText }],
          metadata: { feedlogItemId: triggerItemId },
        },
      }
      const agent = new Agent({
        id: 'feedlog-slack-agent',
        name: 'FeedLog Slack Agent',
        model: createAgentModel({
          model: process.env.OPENAI_TEXT_MODEL!,
          apiKey: process.env.OPENAI_API_KEY!,
          baseURL: process.env.OPENAI_BASE_URL,
          apiMode: process.env.OPENAI_API_MODE,
        }),
        ...(runtime.memory ? { memory: runtime.memory } : {}),
        inputProcessors: [processor],
        outputProcessors: [processor, ...(runtime.memoryStore ? [new MessageHistory({ storage: runtime.memoryStore })] : [])],
        tools: bundle.tools,
        instructions: systemPrompt,
      })

      const reasoningEffort = resolveAgentReasoningEffort(process.env.AGENT_REASONING_EFFORT, process.env.OPENAI_TEXT_MODEL)
      const apiMode = resolveAgentApiMode(process.env.OPENAI_API_MODE, process.env.OPENAI_TEXT_MODEL ?? '')
      const openaiProviderOptions = {
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(apiMode === 'responses' ? { store: false } : {}),
      }
      let failed = false
      let execError: unknown
      const output = await agent.stream([triggerMsg], {
        runId,
        ...(runtime.memory ? { memory: { thread: conversationId, resource: resourceId, options: { lastMessages: false as const } } } : {}),
        maxSteps: resolveAgentMaxSteps(process.env.AGENT_MAX_STEPS),
        stopWhen: () => bundle.isHandedOff(),
        toolCallConcurrency: 1,
        abortSignal: signal,
        onError: (err) => { failed = true; execError = err },
        onAbort: () => { failed = true },
        ...(Object.keys(openaiProviderOptions).length ? { providerOptions: { openai: openaiProviderOptions } } : {}),
        onStepFinish: (step) => {
          usage = addTokenUsage(usage, step.usage)
        },
      })

      let collected: Awaited<ReturnType<typeof collectConversationReply>> | null = null
      try {
        collected = await collectConversationReply(
          toAISdkStream(output, { from: 'agent', version: 'v7', sendReasoning: false, sendSources: false }),
          replyId,
          async () => {},
        )
      } catch (streamErr) {
        if (bundle.isHandedOff() || handedOffByTool) {
          if (runtime.memory) await runtime.memory.settled().catch(() => {})
          await postHandoffNotice()
          return { status: 'handed_off' }
        }
        throw streamErr
      }
      if (runtime.memory) await runtime.memory.settled()
      if (bundle.isHandedOff() || handedOffByTool) {
        await postHandoffNotice()
        return { status: 'handed_off' }
      }
      if (failed || signal.aborted) {
        throw execError ?? new Error('Slack AI run aborted or failed')
      }
      answerText = collected.message.parts
        .filter(p => p.type === 'text')
        .map(p => p.text)
        .join('\n\n')
        .trim()
    }

    if (bundle.isHandedOff() || handedOffByTool) {
      await postHandoffNotice()
      return { status: 'handed_off' }
    }

    if (!answerText) {
      await confidentialSlackFallback(runtime, input, 'ai_error', 'empty_answer', zh, postToSlack)
      return { status: 'fallback' }
    }

    answerText = redactSensitivePatterns(answerText)

    let parts = await bundle.resultParts()
    if (!options.customGenerator) {
      const readSourceUrls = await bundle.sourceUrls()
      const citedIds = [...new Set(parts.flatMap(p => p.type === 'article_reference' ? p.articles.map(a => a.article_id) : []))]
      if (citedIds.length) {
        const candidates = await bundle.citationCandidates()
        const verdict = await verifyHelpCitations(questionText, answerText, candidates, {
          timeoutMs: 10_000,
          context: { historyComplete: true, messages: threadCtx.plainHistory },
        })
        const verifiedIds = new Set(verdict.matches.map(m => m.id))
        parts = keepVerifiedHelpReferences(parts, verifiedIds)
        answerText = removeUnverifiedAnswerLinks(answerText, candidates, verifiedIds, readSourceUrls)
      } else if (readSourceUrls.length) {
        answerText = removeUnverifiedAnswerLinks(answerText, [], new Set(), readSourceUrls)
      }
    }

    const content = contentSchema.parse({
      parts: [{ type: 'text' as const, text: answerText }, ...parts],
    })

    const saved = await completeSlackAiRun(runtime, conversationId, conn.orgId, conn.id, runId, replyId, content, usage)
    if (!saved.committed) {
      return { status: 'cancelled' }
    }

    // Re-check immediately before Slack send to close the post-commit human takeover / kill-switch window
    const { rows: [preSendState] } = await pool.query<{
      conv_status: string
      conn_status: string
      conn_settings: SlackConnectionSettings | null
    }>(
      `SELECT c.status AS conv_status, ic.status AS conn_status, ic.settings AS conn_settings
       FROM conversation c
       JOIN integration_connection ic ON ic.id = $2 AND ic.org_id = c.org_id
       WHERE c.id = $1 AND c.org_id = $3`,
      [conversationId, conn.id, conn.orgId],
    )
    if (
      !preSendState
      || preSendState.conv_status !== 'ai_handling'
      || preSendState.conn_status !== 'active'
      || !normalizeSlackSettings(preSendState.conn_settings).aiReplyEnabled
    ) {
      return { status: 'cancelled' }
    }

    const refs = parts.flatMap(p => p.type === 'article_reference' ? p.articles : [])
    const formatRefLink = (r: { slug?: string; title: string; locale?: string; url?: string }) => {
      const safeTitle = r.title
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\|/g, '｜')
      let resolvedUrl = r.url?.trim() || ''
      if (!resolvedUrl && r.slug) {
        const helpPath = r.locale && r.locale !== 'en' ? `/${r.locale}/help/${r.slug}` : `/help/${r.slug}`
        try {
          resolvedUrl = new URL(helpPath, publicOrigin).href
        } catch {
          resolvedUrl = ''
        }
      }
      return resolvedUrl ? `<${resolvedUrl}|${safeTitle}>` : safeTitle
    }
    const refLine = refs.length
      ? `\n\n${zh ? '📚 参考文档：' : '📚 Reference: '}${refs.map(formatRefLink).join(' · ')}`
      : ''
    const slackText = `${markdownToSlackMrkdwn(answerText)}${refLine}\n${localizedFooter(zh)}`

    const posted = await postToSlack(slackText)
    if (posted.ok && posted.ts) {
      await pool.query(
        'UPDATE conversation_item SET external_message_id = $1 WHERE id = $2',
        [`${conn.orgId}:slack:${conn.externalAccountId}:${channelId}:${posted.ts}`, replyId],
      ).catch(() => {})
    }

    return { status: 'replied' }
  } catch (err) {
    // If handoff_to_human succeeded before the stream stopped/aborted (e.g. finishReason='tool-calls'),
    // always post the customer-facing handoff confirmation to Slack before checking run cancellation.
    if (handedOffByTool) {
      await postHandoffNotice()
      return { status: 'handed_off' }
    }
    // If cancelled due to human takeover, exit silently without posting anything to Slack
    const { rows: [runRow] } = await pool.query<{ status: string }>(
      'SELECT status FROM agent_run WHERE id = $1',
      [runId],
    ).catch(() => ({ rows: [] as Array<{ status: string }> }))
    if (runRow?.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    console.warn('[slack-ai] Falling back to human Inbox', {
      conversationId,
      runId,
      error: err instanceof Error ? err.message : String(err),
    })
    await confidentialSlackFallback(runtime, input, 'ai_error', 'ai_error', zh, postToSlack)
    return { status: 'fallback' }
  } finally {
    stopWatching()
    await react('reactions.remove')
  }
}
