import OpenAI from 'openai'
import { asc, eq } from 'drizzle-orm'
import { hasKnownSamplePrefix } from '../../../shared/utils/sample-prefix'
import { board } from '../../db/schemas'
import { resolveInboxAssistConfig } from '../inbox/rewrite'
import { searchSimilarByText } from '../../utils/similar'

type DrizzleLike = ReturnType<typeof useDB>

export interface FeedbackDraftResult {
  draft: {
    boardId: string | null
    title: string
    description: string
    aiGenerated: boolean
  }
  similarPosts: Array<{
    id: string
    slug: string
    title: string
    status: string
    voteCount: number
    boardId: string | null
  }>
}

const LEADING_FILLER_RE = /^(?:(?:@feedlog(?:\s+test)?|hi|hello|hey|dear|team)(?:[\s,!，。！？：:、~～]+|$)|(?:你好呀?|您好|哈喽|嗨|请问一下?|请问|麻烦(?:帮我|问下|问一下)?|打扰(?:一下|了)?|不好意思)[\s,!，。！？：:、~～]*)/iu

function stripLeadingGreetings(raw: string): string {
  let out = raw.replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 4; i++) {
    const next = out.replace(LEADING_FILLER_RE, '').trim()
    if (!next || next === out) break
    out = next
  }
  return out
}

function parseDraftJson(raw: string): { boardId?: unknown; title?: unknown; description?: unknown } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trim()
  try {
    const parsed = JSON.parse(unfenced) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as { boardId?: unknown; title?: unknown; description?: unknown }) : null
  } catch {
    return null
  }
}

export function fallbackDistillFeedback(
  text: string,
  boards: Array<{ id: string; name: string }>,
  preferredBoardId?: string | null,
): { boardId: string | null; title: string; description: string } {
  const cleaned = stripLeadingGreetings(text)
  const firstClause = cleaned.split(/(?<=[.!?。！？\n])\s+/)[0]?.trim() || cleaned
  const title = firstClause.length > 72 ? `${firstClause.slice(0, 71).trim()}…` : firstClause
  const lower = cleaned.toLowerCase()
  const bugHint = /(bug|error|broken|crash|stuck|fail|issue|报错|失败|卡住|无法)/i.test(lower)
  const matchedBoard = (preferredBoardId ? boards.find(b => b.id === preferredBoardId) : undefined)
    ?? (bugHint ? boards.find(b => /bug|issue|问题|缺陷/i.test(b.name)) : boards.find(b => /feature|request|需求|建议/i.test(b.name)))
    ?? boards[0]
    ?? null

  return {
    boardId: matchedBoard?.id ?? null,
    title: title || 'Customer feedback',
    description: cleaned || text.trim(),
  }
}

export async function draftFeedbackFromMessage(
  db: DrizzleLike,
  input: {
    orgId: string
    text: string
    contextText?: string
    defaultBoardId?: string | null
    userId?: string
    skipSimilarSearch?: boolean
  },
): Promise<FeedbackDraftResult> {
  const orgBoards = await db
    .select({ id: board.id, name: board.name, description: board.description })
    .from(board)
    .where(eq(board.orgId, input.orgId))
    .orderBy(asc(board.position), asc(board.createdAt))

  const fallback = fallbackDistillFeedback(input.text, orgBoards, input.defaultBoardId)
  let draft = { ...fallback, aiGenerated: false }

  const aiConfig = resolveInboxAssistConfig()
  if (aiConfig && input.text.trim().length > 0) {
    const signal = AbortSignal.timeout(15_000)
    try {
      const client = new OpenAI({ apiKey: aiConfig.apiKey, baseURL: aiConfig.baseURL, maxRetries: 0 })
      const boardListText = orgBoards.length
        ? orgBoards.map(b => `- id: "${b.id}", name: "${b.name}"${b.description ? `, desc: "${b.description}"` : ''}`).join('\n')
        : 'No boards available (use null for boardId).'

      const userParts = [
        `Available boards:\n${boardListText}`,
        `Target customer message:\n${input.text.slice(0, 2000)}`,
      ]
      if (input.contextText?.trim()) {
        userParts.push(`Recent thread context (background only):\n${input.contextText.slice(0, 2000)}`)
      }

      const completion = await client.chat.completions.create({
        model: aiConfig.model,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: [
              'You convert a customer support message into a clean, structured product feedback item for an issue/feature tracker.',
              'Respond strictly with JSON: {"boardId": string|null, "title": string, "description": string}.',
              'Rules:',
              '- Keep the exact language of the customer message.',
              '- Strictly strip all greetings, @mentions, and chat filler (e.g. "你好", "您好", "请问", "麻烦", "Hi", "Hey", "@FeedLog").',
              '- title: concise, neutral product-tracker title summarizing the requested feature or bug (max 60 chars; never include greetings or raw first-person chat phrasing like "你好，我要…" — e.g. "你好，我要开发票" -> "支持开具发票").',
              '- description: clear, structured summary of the customer\'s concrete need or issue without greetings/mentions, preserving key details.',
              '- boardId: choose the single best matching board id from the provided list, or null if none exist.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: userParts.join('\n\n'),
          },
        ],
      }, { signal })

      const rawJson = completion.choices[0]?.message?.content?.trim()
      const parsed = rawJson ? parseDraftJson(rawJson) : null
      if (parsed) {
        const validBoardId = typeof parsed.boardId === 'string' && orgBoards.some(b => b.id === parsed.boardId)
          ? parsed.boardId
          : fallback.boardId
        const rawTitle = typeof parsed.title === 'string' ? stripLeadingGreetings(parsed.title) : ''
        const title = rawTitle ? rawTitle.slice(0, 180) : fallback.title
        const rawDesc = typeof parsed.description === 'string' ? stripLeadingGreetings(parsed.description) : ''
        const description = rawDesc || fallback.description
        draft = { boardId: validBoardId, title, description, aiGenerated: true }
      }
    } catch (err) {
      console.warn('[feedback-draft] AI draft failed, falling back:', err instanceof Error ? err.message : String(err))
    }
  }

  let similarPosts: FeedbackDraftResult['similarPosts'] = []
  if (!input.skipSimilarSearch) {
    try {
      const searchText = `${draft.title}\n${fallback.description}`.trim()
      const found = await searchSimilarByText(searchText, {
        orgId: input.orgId,
        limit: 10,
        userId: input.userId,
      })
      similarPosts = found
        .filter(p => !hasKnownSamplePrefix(p.title))
        .slice(0, 5)
        .map(p => ({
          id: p.id,
          slug: p.slug,
          title: p.title,
          status: p.status,
          voteCount: p.voteCount,
          boardId: p.boardId ?? null,
        }))
    } catch {
      similarPosts = []
    }
  }

  return { draft, similarPosts }
}
