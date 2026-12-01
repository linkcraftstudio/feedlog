// Email sending abstraction — Registry pattern
// Auto-imported by Nitro, available in all server/ code

export interface SendEmailOptions {
  to: string
  fromName?: string // sender display name, resolved once by the caller; the provider's default without it
  idempotencyKey?: string
  subject: string
  html: string
  text?: string
  headers?: Record<string, string> // custom headers, e.g. List-Unsubscribe (RFC 8058)
}

export interface EmailProvider {
  name: string
  send(options: SendEmailOptions): Promise<void>
}

// Resend allows 10 requests a second per team and answers 429 above that, with
// Retry-After in seconds. A status email loops over every follower of a post, so
// a post with more than 10 followers goes faster than that. A 429 means that
// Resend did not take the email, so sending it again cannot deliver it twice.
export function resendRetryDelay(retryAfter: string | null | undefined): number {
  const seconds = Number(retryAfter)
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 5) * 1000 : 1000
}

export const RESEND_RETRY = {
  retry: 3,
  retryStatusCodes: [429],
  retryDelay: (context: { response?: { headers: Headers } }) => resendRetryDelay(context.response?.headers.get('retry-after')),
}

// --- Registry ---
const providers = new Map<string, EmailProvider>()

export function registerEmailProvider(provider: EmailProvider) {
  providers.set(provider.name, provider)
}

export function resolveEmailProvider(): EmailProvider {
  const preferred = process.env.EMAIL_PROVIDER

  // 1. Explicitly specified provider
  if (preferred && providers.has(preferred))
    return providers.get(preferred)!

  // 2. Fallback by priority
  for (const name of ['resend', 'console']) {
    if (providers.has(name)) return providers.get(name)!
  }

  throw new Error('No email provider registered')
}

// The From header of a provider that takes one string. A given name is quoted
// and loses quotes and line breaks, so an organization name cannot add headers.
export function formatSender(address: string, name?: string): string {
  return `${name ? `"${name.replace(/["\\\r\n]/g, '')}"` : 'FeedLog'} <${address}>`
}

// `.invalid` is reserved by RFC 2606 and can never resolve. Guest rows and
// seeded sample customers carry such addresses, so every send path treats them
// as having no email instead of handing them to a provider.
export function isUndeliverableEmail(email: string | null | undefined): boolean {
  return !!email && /\.invalid$/i.test(email.trim())
}

export async function sendEmail(options: SendEmailOptions): Promise<void> {
  if (isUndeliverableEmail(options.to)) return
  // Defense-in-depth: a subject is a single header line, so collapse any CR/LF —
  // a subject carrying user data (post title, org name) can't inject extra headers.
  const subject = options.subject.replace(/[\r\n]+/g, ' ')
  await resolveEmailProvider().send({ ...options, subject })
}
