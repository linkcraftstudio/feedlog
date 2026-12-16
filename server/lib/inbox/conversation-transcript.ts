import type { Content } from '../../../shared/agent/content'

export type TranscriptRole = 'customer' | 'support' | 'ai_assistant' | 'internal_note'

export interface TranscriptTurn {
  seq: number
  role: TranscriptRole
  text: string
}

export interface TranscriptPool {
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>
}

export interface LoadConversationTranscriptOptions {
  conversationId: string
  orgId: string
  limit?: number
  maxCharsPerTurn?: number
  includeInternalNotes?: boolean
}

const ROLE_MAP: Record<string, TranscriptRole> = {
  customer: 'customer',
  staff: 'support',
  agent: 'ai_assistant',
  internal_note: 'internal_note',
}

/**
 * Extracts a plain-text representation of a conversation item's content parts
 * for staff-side AI context. Keeps text parts, represents image parts as
 * `[image]`, and drops system/card/reference parts.
 */
export function transcriptText(content: Content | null | undefined): string {
  if (!content?.parts?.length) return ''
  const chunks: string[] = []
  for (const part of content.parts) {
    if (part.type === 'text' && typeof part.text === 'string') {
      const trimmed = part.text.trim()
      if (trimmed) chunks.push(trimmed)
    } else if (part.type === 'image') {
      chunks.push('[image]')
    }
  }
  return chunks.join('\n').trim()
}

/**
 * Loads recent conversation turns for staff-side assistants (Inbox AI Assist,
 * future Operator/Copilot). Scoped strictly by `orgId`, excludes system rows
 * and incomplete/failed agent runs, and excludes internal notes by default.
 * Returns turns in chronological order (oldest first).
 */
export async function loadConversationTranscript(
  pool: TranscriptPool,
  options: LoadConversationTranscriptOptions,
): Promise<TranscriptTurn[]> {
  const rawLimit = options.limit ?? 10
  const limit = Math.max(1, Math.min(50, Math.floor(rawLimit)))
  const maxCharsPerTurn = Math.max(1, Math.floor(options.maxCharsPerTurn ?? 500))
  const authorTypes = options.includeInternalNotes
    ? ['customer', 'staff', 'agent', 'internal_note']
    : ['customer', 'staff', 'agent']

  const { rows } = await pool.query<{
    seq: number | string
    author_type: string
    content: Content
  }>(
    `SELECT i.seq, i.author_type, i.content
     FROM conversation_item i
     JOIN conversation c ON c.id = i.conversation_id
     LEFT JOIN agent_run r ON r.id = i.agent_run_id
     WHERE i.conversation_id = $1
       AND c.org_id = $2
       AND i.author_type = ANY($3::text[])
       AND (i.author_type <> 'agent' OR r.status = 'completed')
     ORDER BY i.seq DESC
     LIMIT $4`,
    [options.conversationId, options.orgId, authorTypes, limit],
  )

  const turns: TranscriptTurn[] = []
  for (const row of rows) {
    const role = ROLE_MAP[row.author_type]
    if (!role) continue
    let text = transcriptText(row.content)
    if (!text) continue
    if (text.length > maxCharsPerTurn) {
      text = maxCharsPerTurn === 1 ? '…' : `${text.slice(0, maxCharsPerTurn - 1)}…`
    }
    turns.push({
      seq: Number(row.seq),
      role,
      text,
    })
  }

  turns.reverse()
  return turns
}
