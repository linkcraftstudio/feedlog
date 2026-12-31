import { agentTiming } from './timing'
import { citationSourcesInput, loadCitationCandidates, type CitationSources } from './citation-evidence'
import { listHelpCatalog } from './help-catalog'
import { AgentDependencyTimeout, withDependencyTimeout } from './dependency-timeout'
import { HelpEmbeddingError } from '../help-search/embedding'
import { handoff } from '../inbox/service'
import { handoffReason } from '../../../shared/inbox/state'
import { handoffCustomerNoticeInput } from './handoff-notice'
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { uuidv7 } from 'uuidv7'
import { createHash } from 'node:crypto'
import slugify from 'slugify'
import { getRequestURL, type H3Event } from 'h3'
import type { PoolClient } from 'pg'
import { stripMarkdown, generateExcerpt } from '../../../shared/utils/markdown'
import { isActorAdmin, type OrgListSession } from '../../../shared/utils/notifications'
import type { Part, FeedbackPart, StreamEvent } from '../../../shared/agent/content'
import { agentRuntime, transaction, lockConversation, type Actor } from './runtime'
import type { AgentPromptContext } from './prompts/system'
import { resolvePortalModules } from '../../../shared/utils/portal-modules'
import { searchKnowledgeBase, knowledgeBaseSearchInput } from './knowledge-search'
import { readWebSourcePage } from '../../services/web-source'

interface FeedbackRow {
  id: string; author_id: string; title: string; content: string; slug: string
  status: string; visibility: string; board_id: string; board_name: string | null; vote_count: number
  merged_to?: string | null
  has_voted: boolean; subscribed: boolean; edit_window_open: boolean; community_activity: boolean
}
type Effect = { id: string; kind: string; triggerId: string; feedbackId?: string }
export function feedlogTools(event: H3Event, actor: Actor, conversationId: string, runId: string, triggerId: string, signal: AbortSignal, emit: (event: StreamEvent) => void, promptContext: AgentPromptContext, onHandoff?: (unavailable?: boolean) => void, onFailure?: () => void) {
  const runtime = agentRuntime(event)
  const { pool, memory } = runtime
  const cards: Part[] = []
  const references = new Map<string, { sourceType: 'help_article' | 'web_page'; article_id: string; slug: string; title: string; locale?: string; customer_visible: boolean; url?: string }>()
  const evidence = new Map<string, string>()
  let handedOff = false
  let selectedCitations: CitationSources = []
  let selectedEvidence = new Map<string, { content: string; title: string }>()
  const referenceKey = (sourceType: string, id: string) => `${sourceType}:${id}`
  const hash = (title: string, content: string) => createHash('sha256').update(`${title}\n${content}`).digest('hex')
  const addCard = (card: FeedbackPart) => {
    const i = cards.findIndex(p => p.type === card.type && 'feedback_id' in p && p.feedback_id === card.feedback_id)
    if (i >= 0) cards[i] = card; else cards.push(card)
    return card
  }
  async function active(client: PoolClient) {
    signal.throwIfAborted()
    await lockConversation(client, conversationId, actor)
    // now() is frozen at BEGIN, so a slow tool must check the advancing clock.
    const { rowCount } = await client.query("SELECT id FROM agent_run WHERE id=$1 AND conversation_id=$2 AND status='running' AND deadline_at > clock_timestamp()", [runId, conversationId])
    if (!rowCount) throw new Error('Run is no longer active')
  }
  async function effects() {
    const thread = await memory.getThreadById({ threadId: conversationId })
    return { thread, entries: (thread?.metadata?.effects ?? {}) as Record<string, Effect> }
  }
  async function reserve(kind: string, feedbackId?: string) {
    const { thread, entries } = await effects()
    const key = `${triggerId}:${kind}:${feedbackId ?? ''}`
    if (entries[key]) return entries[key]!
    const entry = { id: uuidv7(), kind, triggerId, feedbackId }
    // Reserve before the business write, so a crash after commit still leaves provenance.
    await memory.updateThread({ id: conversationId, metadata: { ...thread?.metadata, effects: { ...entries, [key]: entry } } })
    return entry
  }
  async function createdIds(kind: string) {
    const { entries } = await effects()
    return new Set(Object.values(entries).filter(entry => entry.kind === kind).map(entry => entry.id))
  }
  async function owned(id: string, kind: string) {
    if (!(await createdIds(kind)).has(id)) throw new Error('Only content created by this Agent in this conversation can be edited')
  }
  function feedbackEditable(p: FeedbackRow, ids: Set<string>) {
    return p.author_id === actor.customerId && ids.has(p.id) && p.edit_window_open && !p.community_activity
  }
  function feedbackDetails(p: FeedbackRow, ids: Set<string>) {
    const visibility = p.visibility === 'private' ? 'private' as const : 'public' as const
    return { feedback_id: p.id, title: p.title, content: p.content, slug: p.slug, url: new URL(`/p/${p.slug}`, getRequestURL(event).origin).href,
      status: p.status, visibility, is_author: p.author_id === actor.customerId, board_name: p.board_name, vote_count: p.vote_count, has_voted: p.has_voted, subscribed: p.subscribed,
      editable: feedbackEditable(p, ids) }
  }
  async function postRow(client: Pick<PoolClient, 'query'>, id: string, forUpdate = false) {
    const { rows: [p] } = await client.query(`SELECT p.*,b.name AS board_name, EXISTS(SELECT 1 FROM vote v WHERE v.post_id=p.id AND v.user_id=$3) AS has_voted,
      EXISTS(SELECT 1 FROM post_subscription s WHERE s.post_id=p.id AND s.user_id=$3) AS subscribed,
      p.created_at>now()-interval '10 minutes' AS edit_window_open,
      (EXISTS(SELECT 1 FROM vote v WHERE v.post_id=p.id AND v.user_id<>$3) OR EXISTS(SELECT 1 FROM comment c WHERE c.post_id=p.id AND c.author_id<>$3)) AS community_activity
      FROM post p LEFT JOIN board b ON b.id=p.board_id AND b.org_id=p.org_id
      WHERE p.id=$1 AND p.org_id=$2 AND p.merged_to IS NULL AND (p.visibility='public' OR p.author_id=$3)${forUpdate ? ' FOR UPDATE OF p' : ''}`, [id, actor.orgId, actor.customerId])
    if (!p) throw new Error('Feedback not found or already merged')
    return p
  }
  function card(p: FeedbackRow, type: FeedbackPart['type'], comment?: { id: string; content: string }): FeedbackPart {
    const visibility = p.visibility === 'private' ? 'private' as const : 'public' as const
    return { type, feedback_id: p.id, slug: p.slug, title: p.title, board_id: p.board_id, board_name: p.board_name ?? 'Feedback',
      status_id: p.status, visibility, vote_count: p.vote_count, has_voted: p.has_voted,
      ...(comment ? { comment_id: comment.id, comment_text: comment.content } : {}) } as FeedbackPart
  }
  function tool<T extends z.ZodType>(name: string, description: string, inputSchema: T, execute: (input: z.infer<T>) => Promise<unknown>) {
    return createTool({ id: name, description, inputSchema, execute: async (input, context) => {
      signal.throwIfAborted()
      if (handedOff) return { skipped: true, reason: 'Conversation already handed off to human support' }
      const callId = context?.agent?.toolCallId ?? uuidv7()
      const startedAt = Date.now()
      agentTiming('tool_start', { runId, name })
      emit({ type: 'tool', runId, callId, name, phase: 'start', data: input })
      try {
        const result = await (['search_knowledge_base', 'read_help_article', 'list_help_articles', 'read_conversation_history', 'search_feedback', 'read_web_page'].includes(name)
          ? withDependencyTimeout(() => execute(input as z.infer<T>), signal)
          : execute(input as z.infer<T>))
        agentTiming('tool_complete', { runId, name, elapsedMs: Date.now() - startedAt })
        emit({ type: 'tool', runId, callId, name, phase: 'finish', data: result, durationMs: Date.now() - startedAt })
        return result
      } catch (error) {
        if (error instanceof AgentDependencyTimeout || error instanceof HelpEmbeddingError) { onFailure?.(); throw error }
        if (signal.aborted) throw error
        const result = { error: error instanceof Error ? error.message : 'Tool failed' }
        emit({ type: 'tool', runId, callId, name, phase: 'finish', data: result, durationMs: Date.now() - startedAt })
        return result
      }
    } })
  }
  async function write<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return transaction(runtime, async client => {
      await active(client)
      const result = await fn(client)
      await active(client)
      return result
    })
  }
  async function attachImages(content: string, images?: string[]) {
    if (!images?.length) return content
    const { rows } = await pool.query(`SELECT part->>'storage_key' AS key FROM conversation_item,
      LATERAL jsonb_array_elements(content->'parts') part
      WHERE conversation_id=$1 AND author_type='customer' AND part->>'type'='image'`, [conversationId])
    const allowed = new Set(rows.map(row => row.key))
    if (images.some(key => !allowed.has(key))) throw new Error('Use images supplied by the customer in this conversation')
    return `${content}\n\n${[...new Set(images)].map(key => `![](attachment:${key})`).join('\n')}`
  }
  const imageInput = z.array(z.string().min(1).max(1000)).max(10).optional().describe('Storage keys of images supplied by this customer in this conversation, relevant to the feedback.')
  async function transfer({ reason, rule_id, customer_notice }: { reason: import('../../../shared/inbox/state').HandoffReason; rule_id?: string; customer_notice: string }) {
    if (handedOff) return { handoff: true, status: 'open', stop: true }
    const rule = reason === 'support_rule' ? promptContext.supportRules.find(rule => rule.id === rule_id) : undefined
    if (reason === 'support_rule' && !rule) return { error: 'Choose a matching configured support rule ID, or use the appropriate other handoff reason.' }
    if (reason !== 'support_rule' && rule_id) return { error: 'rule_id is only valid for support_rule.' }
    try {
      const saved = await handoff(runtime, conversationId, actor.orgId, runId, reason, true, rule, await feedbackResults(), getRequestURL(event).origin, customer_notice)
      if (!saved) throw new Error('Handoff was not completed')
    } catch (error) {
      onHandoff?.(true)
      throw error
    }
    handedOff = true
    onHandoff?.(false)
    return { handoff: true, status: 'open', stop: true }
  }
  const idInput = z.object({ feedback_id: z.uuid() })
  const tools = {
    handoff_to_human: createTool({
      id: 'handoff_to_human', description: 'Transfer this conversation to human support and end AI handling. Never call in parallel with another tool.',
      inputSchema: z.object({ reason: handoffReason, rule_id: z.string().min(1).optional().describe('Required for support_rule: the matching enabled rule ID from the configured support rules. Omit for other reasons.'), customer_notice: handoffCustomerNoticeInput }).strict(),
      execute: transfer,
    }),
    search_knowledge_base: tool('search_knowledge_base', 'Search authorized Help Center articles and indexed websites. Pass 1–4 focused queries; returns ranked candidates with sourceType and id.', knowledgeBaseSearchInput,
      input => searchKnowledgeBase(pool, actor.orgId, input, getRequestURL(event).origin, undefined, signal, promptContext.preferredLocale)),
    read_web_page: tool('read_web_page', 'Read the full body of an indexed website page by id from search_knowledge_base.', z.object({ id: z.uuid() }), async ({ id }) => {
      const page = await readWebSourcePage(pool, actor.orgId, id, true)
      evidence.set(referenceKey('web_page', id), page.content)
      references.set(referenceKey('web_page', id), { sourceType: 'web_page', article_id: id, slug: id, title: page.title, customer_visible: true, url: page.url })
      return { id, sourceType: 'web_page', title: page.title, content: page.content, url: page.url }
    }),

    read_help_article: tool('read_help_article', 'Read the full body of an AI-enabled help article by article_id or shortId-slug. customer_visible indicates whether it can be cited publicly.', z.object({ article_id: z.uuid().optional(), slug: z.string().min(1).max(200).optional() }).refine(input => !!input.article_id !== !!input.slug, 'Provide either article_id or slug'), async ({ article_id, slug }) => {
      const preferredLocale = promptContext.preferredLocale || null
      const { rows: [article] } = await pool.query(`SELECT a.id AS article_id,a.short_id,a.slug,
          coalesce(nullif(pref.published_title, ''), a.title) AS title,
          coalesce(nullif(pref.published_content, ''), a.content) AS content,
          (a.status='published' AND c.visible) AS published,
          o.metadata,
          CASE WHEN pref.article_id IS NOT NULL THEN $4 ELSE NULL END AS localized_locale
        FROM help_article a JOIN help_collection c ON c.id=a.collection_id JOIN organization o ON o.id=a.org_id
        LEFT JOIN help_article_locale pref ON pref.article_id=a.id AND pref.locale=$4 AND pref.status='published'
        WHERE (a.id::text=$1 OR a.short_id||'-'||a.slug=$2) AND a.org_id=$3 AND c.org_id=a.org_id AND a.ai_enabled AND c.ai_enabled`, [article_id ?? null, slug ?? null, actor.orgId, preferredLocale])
      if (!article) throw new Error('Article not accessible')
      const route = `${article.short_id}-${article.slug}`
      const customer_visible = article.published && resolvePortalModules(article.metadata).helpCenter
      const resolvedLocale = article.localized_locale ?? promptContext.defaultLocale ?? undefined
      const reference = { article_id: article.article_id, slug: route, title: article.title, ...(resolvedLocale ? { locale: resolvedLocale } : {}), customer_visible }
      evidence.set(referenceKey('help_article', article.article_id), article.content)
      references.set(referenceKey('help_article', article.article_id), { sourceType: 'help_article', ...reference })
      const pathPrefix = article.localized_locale && article.localized_locale !== 'en' ? `/${article.localized_locale}/help/${route}` : `/help/${route}`
      return { ...reference, sourceType: 'help_article', content: article.content, url: customer_visible ? new URL(pathPrefix, getRequestURL(event).origin).href : null }
    }),
    cite_knowledge_sources: tool('cite_knowledge_sources', 'Attach 1–3 read, customer-visible sources (sourceType and id) as reference cards for the final answer. Each call replaces the previous selection.', citationSourcesInput, async input => {
      const { sources } = citationSourcesInput.parse(input)
      const unique = [...new Map(sources.map(source => [referenceKey(source.sourceType, source.id), source])).values()]
      const selected = unique.map(({ sourceType, id }) => {
        const reference = references.get(referenceKey(sourceType, id))
        if (!reference?.customer_visible) throw new Error('Only a read, customer-visible source of the matching type can be cited')
        return { article_id: reference.article_id, slug: reference.slug, title: reference.title, ...(reference.locale ? { locale: reference.locale } : {}), ...(reference.url ? { url: reference.url } : {}) }
      })
      const index = cards.findIndex(p => p.type === 'article_reference')
      const part = { type: 'article_reference' as const, articles: selected }
      if (index >= 0) cards[index] = part; else cards.push(part)
      selectedCitations = unique
      selectedEvidence = new Map(unique.map(source => { const key = referenceKey(source.sourceType, source.id); return [key, { content: evidence.get(key)!, title: references.get(key)!.title }] }))
      return { referenced: selected.length }
    }),
    list_help_articles: tool('list_help_articles', 'Browse AI-enabled help article IDs, titles, descriptions, and collections. Pass nextOffset until null when more entries are needed.', z.object({ offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50) }).strict(), input => listHelpCatalog(pool, actor.orgId, { ...input, preferredLocale: promptContext.preferredLocale })),
    list_feedback_boards: tool('list_feedback_boards', 'List valid feedback boards. Select a relevant board before creating feedback. default_visibility "private" means feedback created there is visible only to this customer and the team, and cannot be voted on.', z.object({}), async () => (await pool.query('SELECT id,name,description,default_visibility FROM board WHERE org_id=$1 ORDER BY position,id', [actor.orgId])).rows),
    search_feedback: tool(
      'search_feedback',
      'Search visible feedback posts (public feedback and this customer\'s own private feedback, including known issues, bugs, and existing feature requests with their statuses). When the customer asks to list or count their own submitted feedback (e.g. "what feedback have I submitted?"), set mine_only=true and omit query to retrieve their full list and exact total (follow next_offset until null if paginated) — never report a keyword search\'s top-8 candidate count as the customer\'s total feedback count. For topic/duplicate lookup, pass query (results are up to 8 ranked candidates; compare details before treating as duplicates or voting). is_author indicates whether the current customer submitted the post — never describe posts with is_author=false as the customer\'s own submissions. editable indicates whether this Agent can edit the feedback for the current customer in this conversation, not the customer\'s general editing permissions.',
      z.object({
        query: z.string().max(300).nullish().describe('A concise description of the customer\'s problem or requested improvement for topic search. Omit when listing all feedback submitted by this customer with mine_only=true.'),
        mine_only: z.boolean().nullish().describe('Set true when the customer asks to view or count all feedback they submitted themselves.'),
        offset: z.number().int().min(0).nullish().describe('Pagination offset used with mine_only=true when next_offset is returned.'),
      }),
      async ({ query, mine_only, offset }) => {
        const trimmedQuery = query?.trim() || undefined
        const pageOffset = offset ?? 0
        const ids = await createdIds('feedback')
        if (mine_only || !trimmedQuery) {
          const pageSize = 50
          const needle = trimmedQuery ?? null
          const [{ rows: countRows }, { rows }] = await Promise.all([
            pool.query<{ total: number }>(
              'SELECT count(*)::int AS total FROM post p WHERE p.org_id=$1 AND p.author_id=$2 AND ($3::text IS NULL OR strpos(lower(p.title), lower($3)) > 0 OR strpos(lower(p.content), lower($3)) > 0)',
              [actor.orgId, actor.customerId, needle],
            ),
            pool.query<FeedbackRow>(
              `SELECT p.*, b.name AS board_name,
                EXISTS(SELECT 1 FROM vote v WHERE v.post_id=p.id AND v.user_id=$2) AS has_voted,
                EXISTS(SELECT 1 FROM post_subscription s WHERE s.post_id=p.id AND s.user_id=$2) AS subscribed,
                (p.merged_to IS NULL AND p.created_at>now()-interval '10 minutes') AS edit_window_open,
                (EXISTS(SELECT 1 FROM vote v WHERE v.post_id=p.id AND v.user_id<>$2) OR EXISTS(SELECT 1 FROM comment c WHERE c.post_id=p.id AND c.author_id<>$2)) AS community_activity
              FROM post p LEFT JOIN board b ON b.id=p.board_id AND b.org_id=p.org_id
              WHERE p.org_id=$1 AND p.author_id=$2 AND ($3::text IS NULL OR strpos(lower(p.title), lower($3)) > 0 OR strpos(lower(p.content), lower($3)) > 0)
              ORDER BY p.created_at DESC, p.id DESC
              LIMIT $4 OFFSET $5`,
              [actor.orgId, actor.customerId, needle, pageSize, pageOffset],
            ),
          ])
          const total = countRows[0]?.total ?? 0
          const items = rows.map(p => {
            const { content, ...details } = feedbackDetails(p, ids)
            return { ...details, merged: p.merged_to !== null, summary: generateExcerpt(content) }
          })
          return { total, next_offset: pageOffset + items.length < total ? pageOffset + items.length : null, items }
        }
        const matches = await searchSimilarByText(trimmedQuery, { orgId: actor.orgId, userId: actor.customerId, limit: 8, embeddingTimeoutMs: 5000, visibilityScope: { mode: 'author_or_public', authorId: actor.customerId } })
        if (!matches.length) return []
        return Promise.all(matches.map(async match => {
          const p = await postRow(pool, match.id)
          const { content, ...details } = feedbackDetails(p, ids)
          return { ...details, summary: generateExcerpt(content) }
        }))
      },
    ),
    get_feedback: tool('get_feedback', 'Read full feedback, vote/subscription status and visible comments. editable requires ownership, creation in this conversation within ten minutes, and no other users\' votes or comments. Use comments for additions when editing is unavailable. Pass next_comments_cursor to read more comments.', idInput.extend({ comments_cursor: z.uuid().optional() }).strict(), async ({ feedback_id, comments_cursor }) => {
      const p = await postRow(pool, feedback_id)
      const { rows } = await pool.query("SELECT id,author_id,content,created_at,edited_at FROM comment WHERE post_id=$1 AND type='comment' AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 21", [feedback_id, comments_cursor ?? null])
      const ids = await createdIds('comment')
      return { feedback: feedbackDetails(p, await createdIds('feedback')), comments: rows.slice(0, 20).map(c => ({ comment_id: c.id, content: c.content, created_at: c.created_at, edited_at: c.edited_at, editable: c.author_id === actor.customerId && ids.has(c.id) })), next_comments_cursor: rows.length > 20 ? rows[19].id : null }
    }),
    create_feedback: tool('create_feedback', 'Create one feedback post per customer message on a valid board_id. Visibility follows the selected board\'s default setting. Returns the saved post; retries return the already-created post.', z.object({ title: z.string().min(1).max(200), content: z.string().min(1).max(10000), board_id: z.uuid(), images: imageInput }), async input => {
      input.content = await attachImages(input.content, input.images)
      await assertGuestMay(event, actor.session, 'allowPost')
      const { saved, created } = await write(async client => {
        await active(client)
        const { rows: [boardRow] } = await client.query<{ id: string; default_visibility: string }>('SELECT id, default_visibility FROM board WHERE id=$1 AND org_id=$2', [input.board_id, actor.orgId])
        if (!boardRow) throw new Error('Board is not available')
        const visibility = boardRow.default_visibility === 'private' ? 'private' : 'public'
        const effect = await reserve('feedback')
        const slug = `${slugify(input.title, { lower: true, strict: true }).slice(0, 80)}-${effect.id.slice(-8)}`
        const { rowCount: created } = await client.query(`INSERT INTO post (id,org_id,author_id,board_id,title,content,excerpt,slug,content_hash,source_conversation_id,visibility) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`, [effect.id, actor.orgId, actor.customerId, input.board_id, input.title, input.content, generateExcerpt(input.content), slug, hash(input.title, input.content), conversationId, visibility])
        if (created) {
          await client.query('INSERT INTO post_search (post_id,org_id,search_text) VALUES ($1,$2,$3)', [effect.id, actor.orgId, stripMarkdown(`${input.title}\n${input.content}`)])
          if (!isActorAdmin(actor.session as OrgListSession, actor.orgId)) await client.query('INSERT INTO post_subscription (post_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [effect.id, actor.customerId])
        }
        return { saved: await postRow(client, effect.id), created: !!created }
      })
      // Commit first so both search paths can read the feedback before the tool completes.
      await generatePostEmbedding(saved.id, actor.orgId, saved.title, saved.content, saved.content_hash)
      if (created) publishDomainEvent(event, createDomainEvent({ name: 'feedback.created', orgId: actor.orgId, userId: actor.customerId, data: { feedbackId: saved.id, boardId: saved.board_id, source: 'widget', messageId: triggerId } }))
      return { ...addCard(card(saved, 'feedback_created')), feedback: feedbackDetails(saved, await createdIds('feedback')) }
    }),
    update_feedback: tool('update_feedback', 'Correct feedback created by this Agent in this conversation, on behalf of the same customer. Read the current record with get_feedback when preparing a correction. Supply only the fields that need changing; omitted fields keep their current saved values. If supplied, content is the complete revised Markdown body, preserving valid details outside the requested correction. Returns the saved feedback and changed flag. When changed is false, the record already matches and no update card is added.', z.object({
      feedback_id: z.uuid(),
      title: z.string().trim().min(1).max(200).optional().describe('The complete corrected title. Omit to keep the saved title.'),
      content: z.string().min(1).max(10000).refine(value => value.trim().length > 0, 'Content must not be blank').optional().describe('The complete revised Markdown body, not a fragment or an instruction. Preserve valid details and omit this field when only changing the title.'),
    }).strict().refine(input => input.title !== undefined || input.content !== undefined, 'Provide title or content'), async input => {
      const { saved, changed } = await write(async client => {
        await active(client); await owned(input.feedback_id, 'feedback')
        const p = await postRow(client, input.feedback_id, true)
        if (!feedbackEditable(p, await createdIds('feedback'))) throw new Error('Feedback is no longer editable; add a comment with the correction instead')
        const title = input.title ?? p.title
        const content = input.content ?? p.content
        const changed = title !== p.title || content !== p.content
        if (changed) {
          await client.query('UPDATE post SET title=$2,content=$3,excerpt=$4,content_hash=$5,updated_at=now() WHERE id=$1', [p.id, title, content, generateExcerpt(content), hash(title, content)])
          await client.query('UPDATE post_search SET search_text=$2 WHERE post_id=$1', [p.id, stripMarkdown(`${title}\n${content}`)])
        }
        const saved = await postRow(client, p.id)
        return { saved, changed }
      })
      if (changed) {
        await generatePostEmbedding(saved.id, actor.orgId, saved.title, saved.content, saved.content_hash)
        addCard(card(saved, 'feedback_updated'))
      }
      return { changed, feedback: feedbackDetails(saved, await createdIds('feedback')) }
    }),
    upvote_and_subscribe_feedback: tool('upvote_and_subscribe_feedback', 'Ensure a vote and subscription only when the customer explicitly expresses the same need or requests voting. Voting is disabled on private feedback. Admin accounts can vote on public feedback but cannot subscribe.', idInput, async ({ feedback_id }) => {
      await assertGuestMay(event, actor.session, 'allowVote')
      return write(async client => {
        await active(client)
        // Row lock: serializes with a concurrent public → private switch.
        const p = await postRow(client, feedback_id, true)
        if (p.visibility === 'private') throw new Error('Voting is disabled for private feedback')
        const { rowCount } = await client.query('INSERT INTO vote (post_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [feedback_id, actor.customerId])
        if (rowCount) await client.query('UPDATE post SET vote_count=vote_count+1 WHERE id=$1', [feedback_id])
        const subscribed = !isActorAdmin(actor.session as OrgListSession, actor.orgId)
        if (subscribed) await client.query('INSERT INTO post_subscription (post_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [feedback_id, actor.customerId])
        const notification_available = subscribed && !isGuestSession(actor.session) && !!actor.session.user.email && resolveEmailProvider().name !== 'console'
        return { ...addCard(card(await postRow(client, feedback_id), 'feedback_upvoted')), subscribed, notification_available }
      })
    }),
    add_feedback_comment: tool('add_feedback_comment', 'Add the customer\'s new details to existing feedback. One comment per target feedback per customer message; retries return the already-created comment.', z.object({ feedback_id: z.uuid(), content: z.string().min(1).max(5000), images: imageInput }), async input => {
      input.content = await attachImages(input.content, input.images)
      const { p, comment, created, part } = await write(async client => {
        await active(client)
        const p = await postRow(client, input.feedback_id)
        if (p.author_id !== actor.customerId) await assertGuestMay(event, actor.session, 'allowComment')
        const effect = await reserve('comment', p.id)
        const { rowCount } = await client.query('INSERT INTO comment (id,post_id,author_id,content) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING', [effect.id, p.id, actor.customerId, input.content])
        if (rowCount) await client.query('UPDATE post SET comment_count=comment_count+1 WHERE id=$1', [p.id])
        const { rows: [comment] } = await client.query('SELECT id,content FROM comment WHERE id=$1', [effect.id])
        return { p, comment, created: !!rowCount, part: card(await postRow(client, p.id), 'feedback_comment_added', comment) }
      })
      if (created) {
        const authorIsAdmin = isActorAdmin(actor.session as OrgListSession, actor.orgId)
        event.waitUntil(emitCommentNotifications({ orgId: actor.orgId, postId: p.id, snippet: comment.content, actorId: actor.customerId, authorIsAdmin, isTopLevel: true, notifyVoters: true, requestOrigin: getRequestURL(event).origin }).catch(error => console.error('[agent] Comment notification failed', error)))
        if (!authorIsAdmin) event.waitUntil(emitAdminNotification({ orgId: actor.orgId, typeKey: 'post.user_commented', postSlug: p.slug, postTitle: p.title, snippet: comment.content, actorId: actor.customerId, requestOrigin: getRequestURL(event).origin }).catch(error => console.error('[agent] Admin notification failed', error)))
      }
      return addCard(part)
    }),
    update_feedback_comment: tool('update_feedback_comment', 'Correct a comment created by this Agent in this conversation, on behalf of the same customer. Returns changed and the saved comment; unchanged content produces no update card.', z.object({ comment_id: z.uuid(), content: z.string().min(1).max(5000) }), async input => write(async client => {
      await active(client); await owned(input.comment_id, 'comment')
      const { rows: [comment] } = await client.query('SELECT * FROM comment WHERE id=$1 AND author_id=$2', [input.comment_id, actor.customerId])
      if (!comment) throw new Error('Comment is not editable')
      await postRow(client, comment.post_id)
      const changed = comment.content !== input.content
      if (changed) await client.query('UPDATE comment SET content=$2,edited_at=now(),updated_at=now() WHERE id=$1', [comment.id, input.content])
      return { changed, comment: { comment_id: comment.id, feedback_id: comment.post_id, content: input.content },
        ...(changed ? addCard(card(await postRow(client, comment.post_id), 'feedback_comment_updated', { id: comment.id, content: input.content })) : {}) }
    })),
  }
  const enabledTools = Object.fromEntries(Object.entries(tools).filter(([name]) => {
    if (name === 'list_help_articles') return (promptContext.articleCatalog?.total ?? promptContext.articles.length) > 0
    if (['search_knowledge_base', 'read_help_article', 'read_web_page', 'cite_knowledge_sources'].includes(name)) return promptContext.knowledgeEnabled
    if (name === 'create_feedback' || name === 'list_feedback_boards') return promptContext.feedback.create && promptContext.boards.length > 0
    if (name === 'upvote_and_subscribe_feedback') return promptContext.feedback.vote
    return true
  }))
  async function publicReferences() {
    if (!references.size) return []
    const { rows: [org] } = await pool.query('SELECT metadata FROM organization WHERE id=$1', [actor.orgId])
    const { rows: visible } = await pool.query(`SELECT a.id FROM help_article a JOIN help_collection c ON c.id=a.collection_id AND c.org_id=a.org_id
      WHERE a.org_id=$1 AND a.ai_enabled AND c.ai_enabled AND a.status='published' AND c.visible`, [actor.orgId])
    const ids = new Set(resolvePortalModules(org?.metadata).helpCenter ? visible.map(a => a.id) : [])
    const websiteIds = [...references.values()].filter(reference => reference.sourceType === 'web_page').map(reference => reference.article_id)
    if (websiteIds.length) {
      const { rows } = await pool.query(`SELECT d.id FROM ai_training_web_page d JOIN ai_training_website s ON s.id=d.website_id AND s.org_id=d.org_id
        WHERE d.id=ANY($1::uuid[]) AND d.org_id=$2 AND d.indexed_at IS NOT NULL AND s.ai_enabled`, [websiteIds, actor.orgId])
      for (const page of rows) ids.add(page.id)
    }
    return [...references.values()].filter(reference => ids.has(reference.article_id))
  }
  async function sourceUrls() {
    const prefix = (slug: string) => promptContext.preferredLocale && promptContext.preferredLocale !== 'en' ? `/${promptContext.preferredLocale}/help/${slug}` : `/help/${slug}`
    return (await publicReferences()).map(reference => reference.sourceType === 'web_page' ? reference.url!
      : new URL(prefix(reference.slug), getRequestURL(event).origin).href)
  }
  async function citationCandidates() {
    if (!selectedCitations.length) return []
    const visible = new Map((await publicReferences()).map(reference => [referenceKey(reference.sourceType, reference.article_id), reference]))
    const fresh = await loadCitationCandidates(pool, actor.orgId, selectedCitations.map(source => source.id), getRequestURL(event).origin, promptContext.preferredLocale)
    const candidates = selectedCitations.flatMap(source => {
      const key = referenceKey(source.sourceType, source.id), reference = visible.get(key), snapshot = selectedEvidence.get(key), content = snapshot?.content
      const current = fresh.find(candidate => candidate.id === source.id && candidate.sourceType === source.sourceType)
      if (!reference || !content || !current || current.title !== snapshot?.title) return []
      const fullContent = source.sourceType === 'web_page' ? `${content}\n\n[Original source](${reference.url})` : content
      if (current.content !== fullContent) return []
      return [current]
    })
    agentTiming('citation_sources', { runId, read: references.size, selected: selectedCitations.length, accepted: candidates.length })
    return candidates
  }
  async function resultParts() {
    const ids = new Set((await publicReferences()).map(reference => reference.article_id))
    // Later tools may change votes or comments already represented by a card.
    const posts = new Map(await Promise.all([...new Set(cards.flatMap(part => 'feedback_id' in part ? [part.feedback_id] : []))].map(async id => [id, await postRow(pool, id)] as const)))
    const refreshed = await Promise.all(cards.map(async part => {
      if (!('feedback_id' in part)) return part
      let comment
      if ('comment_id' in part) {
        const { rows } = await pool.query("SELECT id,content FROM comment WHERE id=$1 AND post_id=$2 AND type='comment'", [part.comment_id, part.feedback_id])
        comment = rows[0]
        if (!comment) throw new Error('Comment is no longer available')
      }
      return card(posts.get(part.feedback_id), part.type, comment)
    }))
    return refreshed.flatMap<Part>(part => part.type === 'article_reference'
      ? (part.articles.some(a => ids.has(a.article_id)) ? [{ ...part, articles: part.articles.filter(a => ids.has(a.article_id)) }] : [])
      : part.type === 'feedback_upvoted' && cards.some(other => other.type === 'feedback_comment_added' && other.feedback_id === part.feedback_id) ? [] : [part])
  }
  async function feedbackResults() {
    let parts = cards
    try { parts = await resultParts() }
    catch { console.warn('[agent] Preserving confirmed feedback receipts without refresh', { conversationId, runId }) }
    return parts.filter((part): part is FeedbackPart => 'feedback_id' in part)
  }
  return { tools: enabledTools, resultParts, sourceUrls, citationCandidates, feedbackResults, transfer }
}
