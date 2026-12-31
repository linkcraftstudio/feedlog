import crypto from 'node:crypto'

export const SLACK_BOT_SCOPES = [
  'chat:write',
  'chat:write.public',
  'chat:write.customize',
  'channels:read',
  'channels:join',
  'channels:history',
  'groups:read',
  'groups:history',
  'users:read',
  'users:read.email',
  'team:read',
  'commands',
  'reactions:write',
] as const

export interface SlackAppConfig {
  clientId: string
  clientSecret: string
  signingSecret: string
  publicBaseUrl: string
}

export interface SlackChannelSummary {
  id: string
  name: string
  isPrivate: boolean
  isMember: boolean
  isExtShared: boolean
  channelType: 'public' | 'private' | 'shared_external'
}

export function getSlackAppConfig(fallbackOrigin?: string): SlackAppConfig {
  const publicBaseUrl = (
    process.env.SLACK_PUBLIC_BASE_URL
    || process.env.AUTH_DOMAIN
    || process.env.BETTER_AUTH_URL
    || fallbackOrigin
    || ''
  ).trim().replace(/\/+$/, '')

  return {
    clientId: (process.env.SLACK_CLIENT_ID || '').trim(),
    clientSecret: (process.env.SLACK_CLIENT_SECRET || '').trim(),
    signingSecret: (process.env.SLACK_SIGNING_SECRET || '').trim(),
    publicBaseUrl,
  }
}

export function isSlackConfigured(): boolean {
  const cfg = getSlackAppConfig()
  return Boolean(cfg.clientId && cfg.clientSecret)
}

export function verifySlackSignature(
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  signingSecret?: string,
): boolean {
  const secret = (signingSecret ?? getSlackAppConfig().signingSecret).trim()
  if (!secret || !timestampHeader || !signatureHeader) return false
  const ts = Number(timestampHeader)
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    return false
  }
  const base = `v0:${timestampHeader}:${rawBody}`
  const expected = `v0=${crypto.createHmac('sha256', secret).update(base).digest('hex')}`
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signatureHeader, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export interface SlackApiResponse {
  ok: boolean
  error?: string
  response_metadata?: { next_cursor?: string }
  [key: string]: unknown
}

export async function slackApi<T = Record<string, unknown>>(
  method: string,
  botToken: string,
  params: Record<string, unknown> = {},
  mode: 'json' | 'form' | 'query' = 'json',
): Promise<SlackApiResponse & T> {
  let url = `https://slack.com/api/${method}`
  const headers: Record<string, string> = {}
  if (botToken) headers.Authorization = `Bearer ${botToken}`
  let body: string | undefined
  let httpMethod: 'GET' | 'POST' = 'POST'

  if (mode === 'query') {
    httpMethod = 'GET'
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v))
    }
    const qsStr = qs.toString()
    if (qsStr) url += `?${qsStr}`
  } else if (mode === 'form') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    const form = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) form.set(k, String(v))
    }
    body = form.toString()
  } else {
    headers['Content-Type'] = 'application/json; charset=utf-8'
    body = JSON.stringify(params)
  }

  const maxAttempts = 2
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const res = await fetch(url, { method: httpMethod, headers, body, signal: controller.signal })
      return await res.json() as SlackApiResponse & T
    } catch (err) {
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400))
        continue
      }
      return {
        ok: false,
        error: err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'network_error',
      } as SlackApiResponse & T
    } finally {
      clearTimeout(timer)
    }
  }
  return { ok: false, error: 'network_error' } as SlackApiResponse & T
}

export function classifySlackError(errorCode?: string | null): 'auth_error' | 'channel_error' | 'transient' {
  if (!errorCode) return 'transient'
  if (['token_revoked', 'invalid_auth', 'account_inactive', 'not_authed', 'missing_scope'].includes(errorCode)) {
    return 'auth_error'
  }
  if (['not_in_channel', 'channel_not_found', 'is_archived', 'restricted_action'].includes(errorCode)) {
    return 'channel_error'
  }
  return 'transient'
}

export function toChannelType(ch: { is_private?: boolean; is_ext_shared?: boolean }): 'public' | 'private' | 'shared_external' {
  if (ch.is_ext_shared) return 'shared_external'
  if (ch.is_private) return 'private'
  return 'public'
}

export async function listSlackWorkspaceChannels(
  botToken: string,
  options: { maxPages?: number } = {},
): Promise<{
  ok: boolean
  error?: string
  channels: SlackChannelSummary[]
}> {
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 15, 15))
  const byId = new Map<string, SlackChannelSummary>()
  let cursor = ''
  let pages = 0

  while (pages < maxPages) {
    pages++
    const res = await slackApi<{
      channels?: Array<{
        id: string
        name: string
        is_private?: boolean
        is_member?: boolean
        is_archived?: boolean
        is_ext_shared?: boolean
      }>
    }>('conversations.list', botToken, {
      types: 'public_channel,private_channel',
      exclude_archived: 'true',
      limit: '200',
      ...(cursor ? { cursor } : {}),
    }, 'query')

    if (!res.ok) {
      return { ok: false, error: res.error || 'channels_list_failed', channels: [...byId.values()] }
    }

    for (const c of res.channels ?? []) {
      if (c.is_archived || byId.has(c.id)) continue
      byId.set(c.id, {
        id: c.id,
        name: c.name,
        isPrivate: Boolean(c.is_private),
        isMember: Boolean(c.is_member),
        isExtShared: Boolean(c.is_ext_shared),
        channelType: toChannelType(c),
      })
    }

    const next = res.response_metadata?.next_cursor?.trim() || ''
    if (!next) break
    cursor = next
  }

  const channels = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { ok: true, channels }
}

const CHANNEL_CACHE_TTL_MS = 60_000
const channelListCache = new Map<string, { expiresAt: number; channels: SlackChannelSummary[] }>()

export function invalidateSlackChannelCache(connectionId: string): void {
  channelListCache.delete(connectionId)
}

export async function getCachedSlackWorkspaceChannels(
  connectionId: string,
  botToken: string,
  options: { forceRefresh?: boolean; maxPages?: number } = {},
): Promise<{ ok: boolean; error?: string; channels: SlackChannelSummary[] }> {
  const now = Date.now()
  if (!options.forceRefresh) {
    const cached = channelListCache.get(connectionId)
    if (cached && cached.expiresAt > now) {
      return { ok: true, channels: cached.channels }
    }
  }
  const res = await listSlackWorkspaceChannels(botToken, { maxPages: options.maxPages })
  if (res.ok) {
    channelListCache.set(connectionId, {
      expiresAt: now + CHANNEL_CACHE_TTL_MS,
      channels: res.channels,
    })
  }
  return res
}

const PREFERRED_DEFAULT_CHANNEL_RE = /(^|[-_])(support|help|feedback)([-_]|$)/i

/**
 * Picks a safe internal public channel for initial auto-mount.
 * Strictly excludes private channels and Slack Connect (`isExtShared`) channels
 * so internal notifications or traffic never leak to external shared channels.
 */
export function pickDefaultPublicChannel(
  channels: SlackChannelSummary[],
  preferredId?: string | null,
): SlackChannelSummary | undefined {
  const eligible = channels.filter(c => !c.isPrivate && !c.isExtShared)
  if (!eligible.length) return undefined

  if (preferredId) {
    const found = eligible.find(c => c.id === preferredId)
    if (found) return found
  }
  return eligible.find(c => PREFERRED_DEFAULT_CHANNEL_RE.test(c.name) && c.isMember)
    ?? eligible.find(c => PREFERRED_DEFAULT_CHANNEL_RE.test(c.name))
    ?? eligible.find(c => c.isMember)
    ?? eligible[0]
}
