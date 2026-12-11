// Email HTML templates — auto-imported by Nitro.
// Brand primary color matches public/logo.svg.
import { STATUS_CONFIG, type PostStatus } from '../../shared/types/post'
import { normalizeBrandHex, pickBrandForegroundHex } from '../../shared/utils/branding'
import { getEmailCopy, type EmailCopy } from './email-i18n'

const BRAND_COLOR = '#C45A46'
const FONT_STACK = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`

export function renderInboxReplyEmail({ reply, productName, topic, url, locale }: { reply: string; productName: string; topic: string; url?: string; locale?: string }) {
  const copy = getEmailCopy(locale)
  const intro = topic ? copy.inboxReply.introWithTopic(productName, topic) : copy.inboxReply.introDefault(productName)
  const hint = copy.inboxReply.hint(productName)
  const text = [intro, reply, url ? `${copy.inboxReply.ctaTextPrefix}${url}` : '', hint].filter(Boolean).join('\n\n')
  return { text, html: layout({ brandName: productName, preheader: intro, copy, content: `<p>${escapeHtml(intro)}</p><p style="white-space:pre-wrap">${escapeHtml(reply)}</p>${url ? actionButton(escapeHtml(url), escapeHtml(copy.inboxReply.cta)) : ''}<p>${escapeHtml(hint)}</p>` }) }
}

export interface HandoffEmailContext {
  customerName: string; customerEmail?: string; reason: string; summary?: string; lastMessage: string; imageCount: number
}
export function renderInboxHandoffEmail({ productName, url, customerName, customerEmail, reason, summary, lastMessage, imageCount, locale }: HandoffEmailContext & { productName: string; url: string; locale?: string }) {
  const copy = getEmailCopy(locale)
  const subject = copy.handoff.subject(productName, customerName).replace(/[\r\n]/g, ' ').slice(0, 200)
  const intro = copy.handoff.intro(customerName)
  const attachment = imageCount === 1
    ? copy.handoff.attachmentOne
    : imageCount > 1
      ? copy.handoff.attachmentMany(imageCount)
      : ''
  const content = `<p style="color:#737985;font-size:13px;margin-bottom:6px">${escapeHtml(reason)}</p>
    <h1 style="font-size:23px;line-height:1.35;margin:0 0 20px">${escapeHtml(intro)}</h1>
    <p style="border-bottom:1px solid #e5e7eb;padding-bottom:20px"><strong>${escapeHtml(customerName)}</strong>${customerEmail ? ` <span style="color:#737985">${escapeHtml(customerEmail)}</span>` : ''}</p>
    ${summary ? `<p style="color:#737985;font-size:12px;font-weight:600;margin-bottom:6px">${escapeHtml(copy.handoff.summaryLabel)}</p><p style="white-space:pre-wrap">${escapeHtml(summary)}</p>` : ''}
    <p style="color:#737985;font-size:12px;font-weight:600;margin-bottom:6px">${escapeHtml(copy.handoff.latestMessageLabel)}</p>
    ${lastMessage ? `<p style="white-space:pre-wrap;background:#f7f7f6;border-left:3px solid #dbd7d1;padding:14px 18px">${escapeHtml(lastMessage)}</p>` : ''}
    ${attachment ? `<p style="color:#737985;font-size:12px">${escapeHtml(attachment)}</p>` : ''}
    ${actionButton(escapeHtml(url), escapeHtml(copy.handoff.cta))}
    <p style="color:#737985;font-size:12px">${escapeHtml(copy.handoff.footerHint)}</p>`
  return { subject, text: [intro, customerEmail, reason, summary ? `${copy.handoff.summaryTextPrefix}${summary}` : '', lastMessage ? `${copy.handoff.latestMessageTextPrefix}${lastMessage}` : '', attachment, `${copy.handoff.ctaTextPrefix}${url}`].filter(Boolean).join('\n\n'),
    html: layout({ brandName: productName, preheader: summary || lastMessage || attachment, copy, content }) }
}

function layout({ preheader, content, brandName, copy = getEmailCopy('en') }: { preheader: string; content: string; brandName?: string; copy?: EmailCopy }): string {
  return `
<div style="font-family: ${FONT_STACK}; max-width: 600px; margin: 0 auto; padding: 32px 24px; color: #111827; line-height: 1.55;">
  <div style="display: none; max-height: 0; overflow: hidden; mso-hide: all;">${brandName ? escapeHtml(preheader) : preheader}</div>
  <div style="padding-bottom: 20px; border-bottom: 1px solid #e5e7eb; margin-bottom: 24px;">
    <span style="font-size: 20px; font-weight: 700; color: ${BRAND_COLOR}; letter-spacing: -0.01em;">${brandName ? escapeHtml(brandName) : 'FeedLog'}</span>
  </div>
  ${content}
  ${brandName ? `<p style="border-top: 1px solid #e5e7eb; padding-top: 20px; color: #6b7280; font-size: 13px;">&mdash; ${escapeHtml(copy.common.supportSuffix(brandName))}</p>` : signature()}
</div>
`
}

function actionButton(url: string, label: string): string {
  return `<a href="${url}" style="display: inline-block; padding: 12px 24px; background: ${BRAND_COLOR}; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;">${label}</a>`
}

function fallbackLink(url: string, copy: EmailCopy): string {
  const shown = url.length <= 80 ? url : `${url.slice(0, 80)}...`
  return `
<p style="color: #6b7280; margin: 24px 0 4px; font-size: 13px;">${copy.common.fallbackLinkPrompt}</p>
<p style="margin: 0 0 24px; font-size: 12px; word-break: break-all;">
  <a href="${url}" style="color: ${BRAND_COLOR}; text-decoration: underline;">${shown}</a>
</p>
`
}

function expiryNote(text: string): string {
  return `<p style="color: #6b7280; margin: 0 0 24px; font-size: 13px;">${text}</p>`
}

function signature(): string {
  return `
<div style="border-top: 1px solid #e5e7eb; padding-top: 20px; color: #6b7280; font-size: 13px;">
  &mdash; The FeedLog Team<br>
  <a href="https://feedlog.ai" style="color: #6b7280; text-decoration: underline;">feedlog.ai</a>
  &middot;
  <a href="mailto:feedlog.oss@outlook.com" style="color: #6b7280; text-decoration: underline;">feedlog.oss@outlook.com</a>
</div>
`
}

// --- Templates ---

export const verificationSubject = (brandName?: string, locale?: string) =>
  getEmailCopy(locale).verification.subject(brandName ?? 'FeedLog')

export function renderVerificationEmail({ url, name, brandName, locale }: { url: string; name: string; brandName?: string; locale?: string }): string {
  const copy = getEmailCopy(locale)
  const product = escapeHtml(brandName ?? 'FeedLog')
  const v = copy.verification
  return layout({
    brandName,
    copy,
    preheader: v.preheader,
    content: `
<h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">${v.heading}</h2>
<p style="margin: 0 0 12px;">${v.greeting(escapeHtml(name))}</p>
<p style="margin: 0 0 12px;">${v.body(product)}</p>
<ul style="margin: 0 0 24px; padding-left: 20px; color: #374151;">
  <li style="margin-bottom: 4px;">${v.bullets[0]}</li>
  <li style="margin-bottom: 4px;">${v.bullets[1]}</li>
  <li>${v.bullets[2]}</li>
</ul>
${actionButton(url, v.cta)}
${fallbackLink(url, copy)}
${expiryNote(v.expiry(product))}
`,
  })
}

export const invitationSubject = (orgName: string, brandName?: string, locale?: string) => {
  const copy = getEmailCopy(locale)
  const target = brandName === orgName ? orgName : copy.invitation.where(orgName, brandName ?? 'FeedLog')
  return copy.invitation.subject(target)
}

export function renderInvitationEmail({ url, orgName, brandName, locale }: { url: string; orgName: string; brandName?: string; locale?: string }): string {
  const copy = getEmailCopy(locale)
  const inv = copy.invitation
  // A single-organization install is its own brand: say the name once.
  const where = (org: string, brand: string) => brandName === orgName ? org : inv.where(org, brand)
  return layout({
    brandName,
    copy,
    preheader: inv.preheader(brandName ? where(orgName, brandName) : where(escapeHtml(orgName), 'FeedLog')),
    content: `
<h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">${inv.heading(where(escapeHtml(orgName), escapeHtml(brandName ?? 'FeedLog')))}</h2>
<p style="margin: 0 0 12px;">${inv.body}</p>
${actionButton(url, inv.cta)}
${fallbackLink(url, copy)}
${expiryNote(inv.expiry)}
`,
  })
}

export const resetPasswordSubject = (brandName?: string, locale?: string) =>
  getEmailCopy(locale).resetPassword.subject(brandName ?? 'FeedLog')

export function renderResetPasswordEmail({ url, name, brandName, locale }: { url: string; name: string; brandName?: string; locale?: string }): string {
  const copy = getEmailCopy(locale)
  const rp = copy.resetPassword
  return layout({
    brandName,
    copy,
    preheader: rp.preheader,
    content: `
<h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">${rp.heading}</h2>
<p style="margin: 0 0 12px;">${rp.greeting(escapeHtml(name))}</p>
<p style="margin: 0 0 24px;">${rp.body(escapeHtml(brandName ?? 'FeedLog'))}</p>
${actionButton(url, rp.cta)}
${fallbackLink(url, copy)}
${expiryNote(rp.expiry)}
<div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-bottom: 24px;">
  <p style="margin: 0 0 12px; font-weight: 600; color: #111827;">${rp.notYouHeading}</p>
  <p style="margin: 0 0 12px; color: #374151;">${rp.notYouBody}</p>
</div>
`,
  })
}

export const passwordSetSubject = (brandName?: string, locale?: string) =>
  getEmailCopy(locale).passwordSet.subject(brandName ?? 'FeedLog')

export function renderPasswordSetEmail({ name, brandName, locale }: { name: string; brandName?: string; locale?: string }): string {
  const copy = getEmailCopy(locale)
  const ps = copy.passwordSet
  const contactLink = `<a href="mailto:feedlog.oss@outlook.com" style="color: ${BRAND_COLOR}; text-decoration: underline;">feedlog.oss@outlook.com</a>`
  const warning = brandName ? ps.warningWithoutContact : ps.warningWithContact(contactLink)
  return layout({
    brandName,
    copy,
    preheader: ps.preheader,
    content: `
<h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">${ps.heading}</h2>
<p style="margin: 0 0 16px;">${ps.greeting(escapeHtml(name))}</p>
<p style="margin: 0 0 16px;">${ps.body(escapeHtml(brandName ?? 'FeedLog'))}</p>
<p style="margin: 0 0 24px; color: #374151;">${warning}</p>
`,
  })
}

// --- Notification templates ---

// User-authored text (titles, notes, comment snippets) enters the HTML body
// here, so every interpolation is escaped.
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export interface NotificationEmailContent {
  subject: string
  html: string
  text: string
}

const footerReasonFor = (product: string, manages: boolean, copy: EmailCopy) => manages
  ? copy.notification.footerManages(product)
  : copy.notification.footerActivity(product)

// Gray page → centered wordmark → white rounded card → centered footer.
// `product` and `footerReason` arrive HTML-escaped.
function notificationShell(cardInner: string, preheader: string, footerReason: string, product: string, manageLabel: string, preferencesUrl?: string): string {
  return `
<div style="background: #f6f7fb; padding: 40px 16px; font-family: ${FONT_STACK};">
  <div style="display: none; max-height: 0; overflow: hidden; mso-hide: all;">${escapeHtml(preheader)}</div>
  <div style="max-width: 560px; margin: 0 auto;">
    <div style="text-align: center; padding-bottom: 28px;">
      <span style="font-size: 22px; font-weight: 800; color: {{brand}}; letter-spacing: -0.02em;">${product}</span>
    </div>
    <div style="background: #fff; border: 1px solid #eceef3; border-radius: 16px; padding: 40px 36px;">
${cardInner}
    </div>
    <div style="text-align: center; padding: 24px 8px 0; color: #9ca3af; font-size: 12px; line-height: 1.6;">
      <p style="margin: 0;">${footerReason}</p>
      ${preferencesUrl ? `<p style="margin: 8px 0 0;"><a href="${escapeHtml(preferencesUrl)}" style="color: #6b7280; text-decoration: underline;">${escapeHtml(manageLabel)}</a></p>` : ''}
    </div>
  </div>
</div>`
}

function pillButton(url: string, label: string): string {
  return `<div style="text-align: center; margin-top: 32px;"><a href="${url}" style="display: inline-block; padding: 14px 40px; background: {{brand}}; color: {{brandFg}}; text-decoration: none; border-radius: 999px; font-weight: 700; font-size: 16px;">${label}</a></div>`
}

function statusChangeCard(title: string, to: string, copy: EmailCopy, note?: string): NotificationEmailContent {
  const statusKey = (to in STATUS_CONFIG ? to : 'open') as PostStatus
  const cfg = STATUS_CONFIG[statusKey] ?? STATUS_CONFIG.open
  const label = copy.notification.statusLabels[statusKey] ?? cfg.label
  const sc = copy.notification.statusChanged
  const noteHtml = note
    ? `<p style="margin: 20px 0 0; text-align: center; font-size: 15px; color: #6b7280; line-height: 1.7;">${escapeHtml(note)}</p>`
    : ''
  const boldTitle = `<strong style="color: #111827;">${escapeHtml(title)}</strong>`
  const statusBadge = `<span style="color: ${cfg.color}; font-weight: 700;">${escapeHtml(label)}</span>`
  const inner = `
      <p style="margin: 0; text-align: center; font-size: 20px; line-height: 1.5; color: #1f2937;">
        ${sc.htmlBody(boldTitle, statusBadge)}
      </p>${noteHtml}
      ${pillButton('{{postUrl}}', escapeHtml(sc.cta))}`
  return {
    subject: sc.subject(label, title),
    html: inner,
    text: `${sc.textBody(title, label)}${note ? `\n\n${note}` : ''}`,
  }
}

function personCard(title: string, actorName: string, actorImage: string | null | undefined, snippet: string, buttonLabel: string): string {
  const initial = (actorName || '?').charAt(0).toUpperCase()
  // Only trust an http(s) URL as a src; anything else falls back to the initial avatar.
  const safeImage = actorImage && /^https?:\/\//i.test(actorImage) ? actorImage : null
  const avatar = safeImage
    ? `<img src="${escapeHtml(safeImage)}" width="40" height="40" style="border-radius: 999px; display: block;" alt="">`
    : `<div style="width: 40px; height: 40px; border-radius: 999px; background: {{brand}}; color: {{brandFg}}; font-size: 16px; font-weight: 700; text-align: center; line-height: 40px;">${escapeHtml(initial)}</div>`
  return `
      <p style="margin: 0 0 20px; font-size: 17px; font-weight: 700; color: #111827; line-height: 1.4;">${escapeHtml(title)}</p>
      <table cellpadding="0" cellspacing="0" style="width: 100%;"><tr>
        <td width="48" valign="top">${avatar}</td>
        <td valign="top" style="padding-left: 4px;">
          <div style="font-size: 16px; font-weight: 700; color: #111827; margin-bottom: 4px;">${escapeHtml(actorName)}</div>
          <div style="font-size: 15px; color: #6b7280; line-height: 1.7;">${escapeHtml(snippet)}</div>
        </td>
      </tr></table>
      ${pillButton('{{postUrl}}', escapeHtml(buttonLabel))}`
}

function adminReplyCard(title: string, actorName: string, actorImage: string | null | undefined, snippet: string, copy: EmailCopy): NotificationEmailContent {
  const t = copy.notification.adminReplied
  return {
    subject: t.subject(title),
    html: personCard(title, actorName, actorImage, snippet, t.cta),
    text: t.text(actorName, title, snippet),
  }
}

function newFeedbackCard(title: string, actorName: string, actorImage: string | null | undefined, snippet: string, copy: EmailCopy): NotificationEmailContent {
  const t = copy.notification.postCreated
  return {
    subject: t.subject(title),
    html: personCard(title, actorName, actorImage, snippet, t.cta),
    text: t.text(actorName, title, snippet),
  }
}

function userCommentCard(title: string, actorName: string, actorImage: string | null | undefined, snippet: string, copy: EmailCopy): NotificationEmailContent {
  const t = copy.notification.userCommented
  return {
    subject: t.subject(title),
    html: personCard(title, actorName, actorImage, snippet, t.cta),
    text: t.text(actorName, title, snippet),
  }
}

// Dispatch a notification to its template. Returns null for an unknown type so
// the caller logs it rather than sending a blank email.
export function renderNotificationEmail(input: {
  typeKey: string
  postTitle?: string
  postUrl: string
  preferencesUrl?: string
  to?: string
  note?: string
  snippet?: string
  actorName?: string
  actorImage?: string | null
  brandColor?: string
  brandName?: string
  locale?: string
}): NotificationEmailContent | null {
  const copy = getEmailCopy(input.locale)
  const title = input.postTitle || copy.notification.defaultTitle
  let card: NotificationEmailContent | null = null
  let preheader = ''
  const product = input.brandName ?? 'FeedLog'
  let manages = false

  switch (input.typeKey) {
    case 'post.status_changed': {
      const statusKey = ((input.to ?? 'open') in STATUS_CONFIG ? (input.to ?? 'open') : 'open') as PostStatus
      const label = copy.notification.statusLabels[statusKey] ?? STATUS_CONFIG[statusKey].label
      card = statusChangeCard(title, input.to ?? 'open', copy, input.note)
      preheader = copy.notification.statusChanged.preheader(title, label)
      break
    }
    case 'post.admin_replied':
      card = adminReplyCard(title, input.actorName ?? copy.notification.defaultTeam, input.actorImage, input.snippet ?? '', copy)
      preheader = copy.notification.adminReplied.preheader(title)
      break
    case 'post.created':
      card = newFeedbackCard(title, input.actorName ?? copy.notification.defaultSomeone, input.actorImage, input.snippet ?? '', copy)
      preheader = copy.notification.postCreated.preheader(title)
      manages = true
      break
    case 'post.user_commented':
      card = userCommentCard(title, input.actorName ?? copy.notification.defaultSomeone, input.actorImage, input.snippet ?? '', copy)
      preheader = copy.notification.userCommented.preheader(title)
      manages = true
      break
    default:
      return null
  }

  const brand = normalizeBrandHex(input.brandColor)
  const preferencesUrl = input.typeKey === 'post.created' || input.typeKey === 'post.user_commented'
    ? input.preferencesUrl : undefined
  const html = notificationShell(
    card.html.replaceAll('{{postUrl}}', escapeHtml(input.postUrl)),
    preheader,
    footerReasonFor(escapeHtml(product), manages, copy),
    escapeHtml(product),
    copy.common.manageNotifications,
    preferencesUrl,
  )
    .replaceAll('{{brand}}', brand)
    .replaceAll('{{brandFg}}', pickBrandForegroundHex(brand))
  const text = `${card.text}\n\n${copy.common.viewLinkPrefix}${input.postUrl}\n\n—\n${footerReasonFor(product, manages, copy)}${preferencesUrl ? `\n${copy.common.manageNotifications}: ${preferencesUrl}` : ''}`
  return { subject: card.subject, html, text }
}
