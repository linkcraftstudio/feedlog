import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SUPPORTED_LOCALE_CODES } from '../shared/constants/locales'
import { POST_STATUSES } from '../shared/types/post'
import { safeEmailTopic } from '../server/lib/inbox/email-context'
import { resolveInboxEmailLocale } from '../server/lib/inbox/email'
import { EMAIL_COPY, getEmailCopy, type EmailTopicKey } from '../server/utils/email-i18n'
import {
  invitationSubject,
  passwordSetSubject,
  renderInboxHandoffEmail,
  renderInboxReplyEmail,
  renderInvitationEmail,
  renderNotificationEmail,
  renderPasswordSetEmail,
  renderResetPasswordEmail,
  renderVerificationEmail,
  resetPasswordSubject,
  verificationSubject,
} from '../server/utils/email-templates'
import { resolveLocaleFromHeaders } from '../server/utils/user-locale'

const TOPIC_KEYS = Object.keys(EMAIL_COPY.en.inboxReply.topics) as EmailTopicKey[]

test('email-i18n covers all 12 supported locales, 18 inbox topics, and all post statuses', () => {
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const copy = getEmailCopy(locale)
    for (const key of TOPIC_KEYS) {
      if (key === 'other') {
        assert.equal(copy.inboxReply.topics[key], '')
      } else {
        assert.ok(copy.inboxReply.topics[key].length > 0, `${locale} missing topic ${key}`)
      }
    }
    for (const status of POST_STATUSES) {
      assert.ok(copy.notification.statusLabels[status].length > 0, `${locale} missing status ${status}`)
    }
    assert.ok(copy.verification.bullets.length === 3)
  }
})

test('safeEmailTopic returns localized fixed phrases and rejects unsafe inputs', () => {
  assert.equal(safeEmailTopic('refund', 'en'), 'your refund request')
  assert.equal(safeEmailTopic('refund', 'zh'), '退款申请')
  assert.equal(safeEmailTopic('refund', 'ja'), '返金リクエスト')
  assert.equal(safeEmailTopic('<script>alert(1)</script>', 'zh'), '')
  assert.equal(safeEmailTopic('other', 'ja'), '')
})

test('renderInboxReplyEmail renders localized copy and escapes dynamic strings', () => {
  const zhMail = renderInboxReplyEmail({
    productName: 'Acme <App>',
    topic: safeEmailTopic('billing', 'zh'),
    reply: '您好，账单已更新。',
    url: 'https://example.invalid/support',
    locale: 'zh',
  })
  assert.match(zhMail.text, /来自 Acme <App> 关于账单咨询的回复/)
  assert.match(zhMail.html, /继续对话/)
  assert.match(zhMail.html, /Acme &lt;App&gt;/)

  const jaMail = renderInboxReplyEmail({
    productName: 'Acme',
    topic: '',
    reply: 'お問い合わせありがとうございます。',
    locale: 'ja',
  })
  assert.match(jaMail.text, /Acme から返信が届きました/)
})

test('renderInboxHandoffEmail localizes headings while preserving customer lastMessage verbatim', () => {
  const mail = renderInboxHandoffEmail({
    productName: 'Acme',
    url: 'https://example.invalid/dashboard/inbox?conversationId=c1',
    customerName: 'Taro',
    reason: '支持规则 · 账单与退款',
    summary: '客户请求核对重复扣款。',
    lastMessage: 'Please check my double charge!',
    imageCount: 2,
    locale: 'zh',
  })
  assert.match(mail.subject, /需要人工支持/)
  assert.match(mail.html, /AI 问题摘要/)
  assert.match(mail.html, /最新客户消息/)
  assert.match(mail.html, /已附带 2 张图片/)
  assert.ok(mail.text.includes('Please check my double charge!'))
})

test('auth and feedback notification email templates localize cleanly across zh/ja', () => {
  assert.match(verificationSubject('Acme', 'zh'), /确认您的邮箱/)
  assert.match(renderVerificationEmail({ url: 'https://example.invalid/v', name: 'Wei', brandName: 'Acme', locale: 'zh' }), /确认您的邮箱以开始使用/)
  assert.match(invitationSubject('Core', 'Acme', 'ja'), /Acme の Core への招待/)
  assert.match(renderInvitationEmail({ url: 'https://example.invalid/i', orgName: 'Core', brandName: 'Acme', locale: 'ja' }), /招待を承諾する/)
  assert.match(resetPasswordSubject('Acme', 'zh'), /重置您的 Acme 密码/)
  assert.match(renderResetPasswordEmail({ url: 'https://example.invalid/r', name: 'Wei', brandName: 'Acme', locale: 'zh' }), /重置您的密码/)
  assert.match(passwordSetSubject('Acme', 'zh'), /已添加密码/)
  assert.match(renderPasswordSetEmail({ name: 'Wei', brandName: 'Acme', locale: 'zh' }), /您的账户已添加密码/)

  const statusEmail = renderNotificationEmail({
    typeKey: 'post.status_changed',
    postTitle: 'Dark mode',
    postUrl: 'https://example.invalid/p/dark-mode',
    to: 'done',
    brandName: 'Acme',
    locale: 'zh',
  })
  assert.ok(statusEmail)
  assert.equal(statusEmail.subject, '已完成 - "Dark mode"')
  assert.match(statusEmail.html, /查看帖子/)

  const replyEmail = renderNotificationEmail({
    typeKey: 'post.admin_replied',
    postTitle: 'Dark mode',
    postUrl: 'https://example.invalid/p/dark-mode',
    actorName: 'Admin',
    snippet: 'Shipped today!',
    brandName: 'Acme',
    locale: 'ja',
  })
  assert.ok(replyEmail)
  assert.match(replyEmail.subject, /新しいコメント/)
  assert.match(replyEmail.html, /コメントを見る/)
})

test('resolveLocaleFromHeaders prioritizes x-feedlog-locale, then cookie, then accept-language', () => {
  assert.equal(
    resolveLocaleFromHeaders({
      'x-feedlog-locale': 'ja',
      cookie: 'foo=1; i18n_redirected=zh',
      'accept-language': 'fr-FR,fr;q=0.9',
    }),
    'ja',
  )
  assert.equal(
    resolveLocaleFromHeaders({
      cookie: 'i18n_redirected=zh-TW',
      'accept-language': 'en-US,en;q=0.9',
    }),
    'zh-TW',
  )
  assert.equal(
    resolveLocaleFromHeaders({
      'accept-language': 'ko-KR,ko;q=0.9,en;q=0.8',
    }),
    'ko',
  )
})

test('resolveInboxEmailLocale falls back explicitly to English for unsupported customer languages', () => {
  assert.equal(resolveInboxEmailLocale('th', 'zh', 'zh'), 'en')
  assert.equal(resolveInboxEmailLocale('ar', null, 'ja'), 'en')
  assert.equal(resolveInboxEmailLocale('nl', 'fr', 'zh'), 'en')
  assert.equal(resolveInboxEmailLocale('ja', 'en', 'zh'), 'ja')
  assert.equal(resolveInboxEmailLocale(null, 'es', 'zh'), 'es')
  assert.equal(resolveInboxEmailLocale(null, null, 'zh'), 'zh')
})
