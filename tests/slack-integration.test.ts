import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { uuidv7 } from 'uuidv7'
import type { Pool, PoolClient } from 'pg'
import * as schema from '../server/db/schemas'
import { encryptCredentials, decryptCredentials } from '../server/lib/integrations/crypto'
import { pickDefaultPublicChannel, verifySlackSignature } from '../server/lib/integrations/slack-client'
import { resolveSlackUser, isPlaceholderExternalEmail, resolveExternalDisplayEmail } from '../server/lib/integrations/slack-identity'
import { handleSlackEventPayload } from '../server/lib/integrations/slack-inbound'
import { markdownToSlackMrkdwn, redactSensitivePatterns, SLACK_AI_ALLOWED_TOOL_NAMES } from '../server/lib/integrations/slack-ai'
import { deliverSlackInboxReply } from '../server/lib/integrations/slack-outbound'
import { fallbackDistillFeedback } from '../server/lib/integrations/feedback-draft'
import { hasKnownSamplePrefix } from '../shared/utils/sample-prefix'
import {
  notifySlackChangelogPublished,
  notifySlackFeedbackCreated,
  notifySlackFeedbackStatusChanged,
} from '../server/lib/integrations/slack-notifications'
import { listConversations, readInbox } from '../server/lib/inbox/queries'
import { staffCommand } from '../server/lib/inbox/service'
import { listInput, pageInput } from '../shared/inbox/schemas'
import { registerPostLinkBuilder } from '../server/utils/post-link-builder'
import { registerAiReplyCheck } from '../server/utils/ai-reply-check'

process.env.BETTER_AUTH_SECRET = 'test-secret-for-slack-integration-tests'
registerPostLinkBuilder((orgSlug, path) => `https://${orgSlug}.feedlog.test${path}`)

function createPgPoolAdapter(pglite: PGlite): Pool {
  let queue: Promise<void> = Promise.resolve()
  const runQuery = async (sqlText: string, params?: unknown[]) => {
    const res = await pglite.query(sqlText, params)
    return { ...res, rowCount: res.rows.length || res.affectedRows || 0 }
  }
  return {
    query: runQuery,
    connect: async () => {
      let releaseLock!: () => void
      const prev = queue
      queue = new Promise<void>((r) => { releaseLock = r })
      await prev
      let released = false
      const client = {
        query: runQuery,
        release: () => {
          if (released) return
          released = true
          releaseLock()
        },
      } as unknown as PoolClient
      return client
    },
  } as unknown as Pool
}

async function createTestEnv() {
  const pglite = new PGlite()
  await pglite.exec(`
    CREATE TABLE organization (
      id text PRIMARY KEY,
      name text NOT NULL,
      slug text NOT NULL UNIQUE,
      logo text,
      metadata text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE organization_widget (
      org_id text PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT true,
      support_email varchar(320),
      disabled_builtins jsonb NOT NULL DEFAULT '[]'::jsonb,
      custom_rules jsonb NOT NULL DEFAULT '[]'::jsonb,
      conversation_retention_days integer NOT NULL DEFAULT 365,
      launcher_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE organization_setting (
      org_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
      key text NOT NULL,
      value jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, key)
    );
    CREATE TABLE help_collection (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      name text NOT NULL,
      description text,
      locales jsonb NOT NULL DEFAULT '{}'::jsonb,
      visible boolean NOT NULL DEFAULT true,
      ai_enabled boolean NOT NULL DEFAULT true,
      position integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE help_article (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      collection_id uuid NOT NULL REFERENCES help_collection(id) ON DELETE CASCADE,
      short_id text NOT NULL,
      slug text NOT NULL,
      title text NOT NULL,
      description text,
      content text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'published',
      ai_enabled boolean NOT NULL DEFAULT true,
      position integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE help_article_locale (
      article_id uuid NOT NULL REFERENCES help_article(id) ON DELETE CASCADE,
      locale varchar(16) NOT NULL,
      title text NOT NULL DEFAULT '',
      description text,
      content text NOT NULL DEFAULT '',
      published_title text,
      published_description text,
      published_content text,
      status text NOT NULL DEFAULT 'draft',
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (article_id, locale)
    );
    CREATE TABLE ai_training_website (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      url text NOT NULL,
      ai_enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE ai_training_web_page (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      website_id uuid NOT NULL REFERENCES ai_training_website(id) ON DELETE CASCADE,
      url text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      indexed_at timestamptz
    );
    CREATE TABLE "user" (
      id text PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      email_verified boolean NOT NULL DEFAULT false,
      image text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      role text,
      is_anonymous boolean DEFAULT false,
      banned boolean DEFAULT false,
      ban_reason text,
      ban_expires timestamptz,
      locale varchar(16)
    );
    CREATE TABLE member (
      id text PRIMARY KEY,
      organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      role text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      suspended_at timestamptz,
      suspended_reason text
    );
    CREATE TABLE member_preference (
      member_id text PRIMARY KEY REFERENCES member(id) ON DELETE CASCADE,
      locale varchar(16),
      inbox_translation jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE TABLE board (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      name varchar(100) NOT NULL,
      description text,
      position integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE conversation (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      user_id text NOT NULL,
      status text NOT NULL DEFAULT 'ai_handling',
      priority smallint NOT NULL DEFAULT 0,
      state_due_at timestamptz,
      assignee_user_id text,
      title varchar(200),
      preview_text text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      last_message_at timestamptz NOT NULL DEFAULT now(),
      staff_activity_at timestamptz,
      waiting_since timestamptz,
      unread boolean NOT NULL DEFAULT false,
      customer_read_seq bigint NOT NULL DEFAULT 0,
      last_seq bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT conversation_org_id_unique UNIQUE (org_id, id)
    );
    CREATE TABLE agent_run (
      id uuid PRIMARY KEY,
      conversation_id uuid NOT NULL REFERENCES conversation(id),
      trigger_item_id text NOT NULL,
      idempotency_key text NOT NULL,
      status text NOT NULL DEFAULT 'running',
      usage jsonb,
      error text,
      started_at timestamptz NOT NULL DEFAULT now(),
      deadline_at timestamptz NOT NULL,
      finished_at timestamptz
    );
    CREATE UNIQUE INDEX agent_run_active ON agent_run (conversation_id) WHERE status = 'running';
    CREATE TABLE conversation_item (
      id text PRIMARY KEY,
      conversation_id uuid NOT NULL REFERENCES conversation(id),
      seq bigint NOT NULL,
      author_type text NOT NULL,
      author_user_id text REFERENCES "user"(id),
      content jsonb NOT NULL,
      request_hash text,
      context jsonb,
      agent_run_id uuid REFERENCES agent_run(id),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE inbox_mention (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      conversation_id uuid NOT NULL REFERENCES conversation(id),
      item_id text NOT NULL REFERENCES conversation_item(id),
      mentioned_user_id text NOT NULL REFERENCES "user"(id),
      author_user_id text NOT NULL REFERENCES "user"(id),
      read_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE scheduled_task (
      id uuid PRIMARY KEY,
      schedule_at timestamptz NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      kind text NOT NULL,
      ref_id uuid,
      item_id text,
      result text,
      attempts integer NOT NULL DEFAULT 0,
      manual_retry boolean NOT NULL DEFAULT false,
      delivery_mode text NOT NULL DEFAULT 'auto',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX scheduled_task_reference ON scheduled_task (kind, ref_id) WHERE item_id IS NULL;
    CREATE UNIQUE INDEX scheduled_task_reply ON scheduled_task (item_id) WHERE kind = 'inbox_email';
    CREATE TABLE post (
      source_conversation_id uuid,
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      board_id uuid,
      author_id text NOT NULL,
      slug varchar(300) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'open',
      title varchar(200) NOT NULL,
      excerpt varchar(200),
      content text NOT NULL,
      vote_count integer NOT NULL DEFAULT 0,
      comment_count integer NOT NULL DEFAULT 0,
      merged_to uuid,
      content_hash varchar(64),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE changelog (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      author_id text NOT NULL,
      slug varchar(300) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      title varchar(70) NOT NULL,
      content text NOT NULL,
      categories jsonb NOT NULL DEFAULT '[]'::jsonb,
      cover text,
      published_title varchar(70),
      published_content text,
      published_categories jsonb,
      published_cover text,
      published_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `)

  // Apply 0027_private_feedback.sql first, then run 0028_external_integrations.sql TWICE to guarantee idempotency
  const privateFeedbackSql = readFileSync(resolve('server/db/migrations/0027_private_feedback.sql'), 'utf8')
  await pglite.exec(privateFeedbackSql)
  const migrationSql = readFileSync(resolve('server/db/migrations/0028_external_integrations.sql'), 'utf8')
  await pglite.exec(migrationSql)
  await pglite.exec(migrationSql)

  const db = drizzle(pglite, { schema }) as unknown as ReturnType<typeof useDB>
  const pool = createPgPoolAdapter(pglite)

  // Seed org, staff member, boards, help article, and active Slack workspace connection
  const orgId = 'org-acme'
  const staffId = 'staff-1'
  const boardFeatureId = uuidv7()
  const boardBugId = uuidv7()
  const connId = uuidv7()
  const collectionId = uuidv7()
  const articleId = uuidv7()

  await db.insert(schema.organization).values({
    id: orgId,
    name: 'Acme',
    slug: 'acme',
    metadata: JSON.stringify({
      multilingual: { defaultLocale: 'en', supportedLocales: ['en'] },
      portalModules: { helpCenter: true },
    }),
  })
  await db.insert(schema.user).values({
    id: staffId,
    name: 'Alex Chen',
    email: 'alex@acme.test',
    image: 'https://cdn.acme.test/alex.png',
    isAnonymous: false,
  })
  await db.insert(schema.member).values({
    id: 'mem-1',
    organizationId: orgId,
    userId: staffId,
    role: 'owner',
  })
  await db.insert(schema.board).values([
    { id: boardFeatureId, orgId, name: 'Feature Requests', position: 0 },
    { id: boardBugId, orgId, name: 'Bug Reports', position: 1 },
  ])
  await pool.query(
    'INSERT INTO help_collection (id, org_id, name, visible, ai_enabled) VALUES ($1, $2, $3, true, true)',
    [collectionId, orgId, 'Getting Started'],
  )
  await pool.query(
    'INSERT INTO help_article (id, org_id, collection_id, short_id, slug, title, content, status, ai_enabled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)',
    [articleId, orgId, collectionId, 'hc01', 'sso-setup', 'Configure SAML SSO', 'Use Okta or Google Workspace SAML 2.0 in Settings -> SSO.', 'published'],
  )
  await db.insert(schema.integrationConnection).values({
    id: connId,
    orgId,
    provider: 'slack',
    externalAccountId: 'T_ACME',
    externalAccountName: 'Acme HQ',
    botExternalId: 'U_BOT',
    credentialsEncrypted: encryptCredentials({ botToken: 'xoxb-test-token' }),
    status: 'active',
    settings: {
      aiReplyEnabled: true,
      fbShortcutEnabled: true,
      fbDefaultBoardId: boardFeatureId,
      fbDoneLoopEnabled: true,
      feedbackNotifyChannelIds: ['C_TRIAGE', 'C_PRODUCT'],
      changelogNotifyChannelIds: ['C_ANNOUNCE', 'C_CONNECT'],
      unreadyNotifyChannelIds: [],
      notifyEvents: { feedbackNewPost: true, changelogPublished: true },
    },
  })

  return { pglite, db, pool, orgId, staffId, boardFeatureId, boardBugId, connId, articleId }
}

test('AES-256-GCM credentials crypto roundtrip and Slack HMAC signature check', () => {
  const cipher = encryptCredentials({ botToken: 'xoxb-secret-123' })
  assert.ok(cipher.startsWith('v1:'))
  assert.ok(!cipher.includes('xoxb-secret-123'))
  const plain = decryptCredentials<{ botToken: string }>(cipher)
  assert.equal(plain.botToken, 'xoxb-secret-123')

  const rawBody = '{"type":"event_callback"}'
  const ts = String(Math.floor(Date.now() / 1000))
  const secret = 'signing-secret-xyz'
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`).digest('hex')}`
  assert.equal(verifySlackSignature(rawBody, ts, sig, secret), true)
  assert.equal(verifySlackSignature(rawBody, ts, 'v0=bad', secret), false)
  assert.equal(verifySlackSignature(rawBody, String(Number(ts) - 600), sig, secret), false)
})

test('Slack inbound human path: thread alignment, 5-min burst merge, dedup, Slack Connect Layer-1 filter', async () => {
  const { pglite, db, pool, orgId, staffId, connId } = await createTestEnv()
  try {
    // Disable AI on this connection to verify pure human-only flow
    await db
      .update(schema.integrationConnection)
      .set({
        settings: {
          aiReplyEnabled: false,
          fbShortcutEnabled: true,
          fbDoneLoopEnabled: true,
          feedbackNotifyChannelIds: ['C_TRIAGE'],
          changelogNotifyChannelIds: ['C_ANNOUNCE'],
          notifyEvents: { feedbackNewPost: true, changelogPublished: true },
        },
      })
      .where(eq(schema.integrationConnection.id, connId))

    await db.insert(schema.integrationChannelBinding).values([
      {
        id: uuidv7(),
        connectionId: connId,
        orgId,
        provider: 'slack',
        externalChannelId: 'C_CONNECT',
        externalChannelName: 'ext-nova-support',
        channelType: 'shared_external',
        isReady: true,
        triggerMode: 'all',
        enabled: true,
      },
      {
        id: uuidv7(),
        connectionId: connId,
        orgId,
        provider: 'slack',
        externalChannelId: 'C_COMMUNITY',
        externalChannelName: 'community-help',
        channelType: 'public',
        isReady: true,
        triggerMode: 'mention',
        enabled: true,
      },
    ])

    const fakeUsers: Record<string, { teamId: string; name: string; email: string | null; avatarUrl: string | null }> = {
      U_EXT_SARAH: { teamId: 'T_NOVA', name: 'Sarah Lin', email: null, avatarUrl: null },
      U_INT_ALEX: { teamId: 'T_ACME', name: 'Alex Chen', email: 'alex@acme.test', avatarUrl: null },
    }
    const fetcher = async (uid: string) => fakeUsers[uid] ?? null

    // 1. Internal colleague top-level message in Slack Connect channel is ignored
    const internalTop = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_INT_ALEX', text: 'Internal heads up', ts: '1700000001.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(internalTop.handled, false)
    assert.equal(internalTop.reason, 'internal_colleague_top_level')

    // 2. External customer top-level message creates a human-only `open` Slack conversation
    const first = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'SSL is stuck on Pending', ts: '1700000002.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(first.handled, true)
    assert.equal(first.reason, 'created')
    assert.ok(first.conversationId)

    // 3. Duplicate `app_mention` with exact same ts is deduped via external_message_id
    const dup = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'SSL is stuck on Pending', ts: '1700000002.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(dup.handled, false)
    assert.equal(dup.reason, 'duplicate_message')

    // 4. Same customer sends a 2nd top-level message B within 5 minutes -> burst merged into same conversation
    //    AND B's thread_ts is registered in conversation_external_thread AND becomes the latest customer reply thread
    const burst = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Also can we export CSV?', ts: '1700000005.000200' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(burst.handled, true)
    assert.equal(burst.reason, 'appended')
    assert.equal(burst.conversationId, first.conversationId)

    // 4b. Customer replies in a thread under B (ts=1700000005.000200) -> MUST hit the SAME conversation C1 (not create C2)
    const replyUnderB = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Specifically monthly CSV', ts: '1700000006.000100', thread_ts: '1700000005.000200' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(replyUnderB.handled, true)
    assert.equal(replyUnderB.reason, 'appended')
    assert.equal(replyUnderB.conversationId, first.conversationId)

    // 4c. Concurrent top-level sends from the same customer serialize cleanly via pg_advisory_xact_lock (still 1 conversation)
    const [conc1, conc2] = await Promise.all([
      handleSlackEventPayload(db, pool, {
        team_id: 'T_ACME',
        event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Concurrent msg 1', ts: '1700000007.000100' },
      }, { slackUserInfoFetcher: fetcher }),
      handleSlackEventPayload(db, pool, {
        team_id: 'T_ACME',
        event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Concurrent msg 2', ts: '1700000007.000200' },
      }, { slackUserInfoFetcher: fetcher }),
    ])
    assert.equal(conc1.conversationId, first.conversationId)
    assert.equal(conc2.conversationId, first.conversationId)

    // 4d. Workspace-wide dedup blocks inserting the same Slack message into ANY conversation (even if a second conversation exists)
    const duplicateAfterMerge = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Also can we export CSV?', ts: '1700000005.000200' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(duplicateAfterMerge.handled, false)
    assert.equal(duplicateAfterMerge.reason, 'duplicate_message')
    assert.equal(duplicateAfterMerge.conversationId, first.conversationId)

    // 5. `@FeedLog only` community channel ignores unmentioned message, accepts @FeedLog mention
    const ignoredCommunity = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_COMMUNITY', user: 'U_EXT_SARAH', text: 'hello everyone', ts: '1700000010.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(ignoredCommunity.handled, false)
    assert.equal(ignoredCommunity.reason, 'mention_required')

    const mentionedCommunity = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_COMMUNITY', user: 'U_EXT_SARAH', text: '<@U_BOT> need help with SSO', ts: '1700000011.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(mentionedCommunity.handled, true)
    assert.equal(mentionedCommunity.reason, 'created')

    // 6. Inbox listConversations channel filter + hidden placeholder email in readInbox
    const slackList = await listConversations({ pool }, orgId, listInput.parse({ queue: 'all', status: 'all', channel: 'slack' }), staffId)
    assert.equal(slackList.items.length, 2)
    assert.equal(slackList.items[0]!.channel, 'slack')

    const widgetList = await listConversations({ pool }, orgId, listInput.parse({ queue: 'all', status: 'all', channel: 'widget' }), staffId)
    assert.equal(widgetList.items.length, 0)

    const detail = await readInbox({ pool }, orgId, first.conversationId!, pageInput.parse({}), staffId)
    assert.equal(detail.customer.name, 'Sarah Lin')
    assert.equal(detail.customer.email, null) // Slack returned no email -> null (never @external.feedlog.invalid)
    assert.equal(await resolveExternalDisplayEmail(db, orgId, detail.customer.id), null)

    // 7. Staff reply skips widget email scheduling and syncs to Slack thread
    const replyRes = await staffCommand({ pool }, first.conversationId!, orgId, staffId, {
      action: 'reply',
      requestId: uuidv7(),
      content: { parts: [{ type: 'text', text: 'Your SSL cert is active now!' }] },
    }, { canModerate: true })

    const emailTasks = await pool.query("SELECT * FROM scheduled_task WHERE kind = 'inbox_email'")
    assert.equal(emailTasks.rows.length, 0)

    const postedPayloads: Record<string, unknown>[] = []
    const delivery = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: first.conversationId!,
      itemId: replyRes.item.id,
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Your SSL cert is active now!' }] },
      slackPoster: async (_token, payload) => {
        postedPayloads.push(payload)
        return { ok: true, ts: '1700000020.000300' }
      },
    })
    assert.equal(delivery.status, 'sent')
    assert.equal(postedPayloads.length, 1)
    assert.equal(postedPayloads[0]!.channel, 'C_CONNECT')
    // Outbound reply targets the customer's latest active thread (from concurrent top-level msg 2 or 1)
    assert.ok(['1700000007.000100', '1700000007.000200'].includes(String(postedPayloads[0]!.thread_ts)))
    assert.equal(postedPayloads[0]!.username, 'Alex Chen (via FeedLog)')

    // 7b. Customer replies back under original thread A (1700000002.000100) -> lands in C1 and shifts outbound reply target back to A
    const replyUnderA = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Back on the SSL thread A', ts: '1700000025.000100', thread_ts: '1700000002.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(replyUnderA.conversationId, first.conversationId)

    const reply2Res = await staffCommand({ pool }, first.conversationId!, orgId, staffId, {
      action: 'reply',
      requestId: uuidv7(),
      content: { parts: [{ type: 'text', text: 'Following up on thread A!' }] },
    }, { canModerate: true })
    const delivery2 = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: first.conversationId!,
      itemId: reply2Res.item.id,
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Following up on thread A!' }] },
      slackPoster: async (_token, payload) => {
        postedPayloads.push(payload)
        return { ok: true, ts: '1700000026.000300' }
      },
    })
    assert.equal(delivery2.status, 'sent')
    assert.equal(postedPayloads[1]!.thread_ts, '1700000002.000100')

    // 8. Closed conversation is NOT reopened by internal colleague in Slack Connect, IS reopened by customer
    await staffCommand({ pool }, first.conversationId!, orgId, staffId, {
      action: 'close',
      requestId: uuidv7(),
    }, { canModerate: true })

    const colleagueReply = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_INT_ALEX', text: 'Noted internally', ts: '1700000030.000100', thread_ts: '1700000002.000100' },
    }, { slackUserInfoFetcher: fetcher })
    assert.equal(colleagueReply.handled, true)
    const afterColleague = await pool.query('SELECT status FROM conversation WHERE id = $1', [first.conversationId])
    assert.equal(afterColleague.rows[0].status, 'closed')

    await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: 'Wait one more question', ts: '1700000035.000100', thread_ts: '1700000002.000100' },
    }, { slackUserInfoFetcher: fetcher })
    const afterCustomer = await pool.query('SELECT status FROM conversation WHERE id = $1', [first.conversationId])
    assert.equal(afterCustomer.rows[0].status, 'open')
  } finally {
    await pglite.close()
  }
})

test('Slack @FeedLog AI (Option A): 4-layer privacy, silent thread context, human takeover lockout, and confidential quota fallback', async () => {
  const { pglite, db, pool, orgId, staffId, connId, articleId } = await createTestEnv()
  try {
    await db.insert(schema.integrationChannelBinding).values([
      {
        id: uuidv7(),
        connectionId: connId,
        orgId,
        provider: 'slack',
        externalChannelId: 'C_CONNECT',
        externalChannelName: 'ext-nova-support',
        channelType: 'shared_external',
        isReady: true,
        triggerMode: 'all',
        enabled: true,
      },
    ])

    const fakeUsers: Record<string, { teamId: string; name: string; email: string | null; avatarUrl: string | null }> = {
      U_EXT_SARAH: { teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null },
      U_EXT_BOB: { teamId: 'T_NOVA', name: 'Bob Wu', email: 'bob@nova.dev', avatarUrl: null },
      U_INT_ALEX: { teamId: 'T_ACME', name: 'Alex Chen', email: 'alex@acme.test', avatarUrl: null },
    }
    const fetcher = async (uid: string) => fakeUsers[uid] ?? null

    const botPosts: Record<string, unknown>[] = []
    const reactions: string[] = []
    const seenToolNames: string[][] = []
    const seenHistories: Array<Array<{ role: string; text: string }>> = []

    const aiOptions = {
      slackPoster: async (_token: string, payload: Record<string, unknown>) => {
        botPosts.push(payload)
        return { ok: true, ts: `1700099999.000${botPosts.length}` }
      },
      slackReactionFn: async (method: 'reactions.add' | 'reactions.remove') => {
        reactions.push(method)
      },
      customGenerator: async (ctx: {
        toolNames: string[]
        systemPrompt: string
        historyMessages: Array<{ role: 'user' | 'assistant'; text: string }>
        question: string
        addPublicReference: (ref: { article_id: string; slug: string; title: string; url?: string }) => void
      }) => {
        seenToolNames.push(ctx.toolNames)
        seenHistories.push(ctx.historyMessages)
        // Assert Slack privacy prompt is present and write tools are physically absent
        assert.ok(ctx.systemPrompt.includes('Slack Channel Privacy & Safety Rules'))
        ctx.addPublicReference({
          article_id: articleId,
          slug: 'hc01-sso-setup',
          title: 'Configure SAML SSO',
        })
        return { text: 'You can enable SAML 2.0 in Settings -> SSO.' }
      },
    }

    // 1. @FeedLog question creates ai_handling conversation, uses ONLY read-only + handoff tools, sets +48h state_due_at
    const ai1 = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> How do we set up SAML SSO?', ts: '1700001001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.equal(ai1.handled, true)
    assert.equal(ai1.reason, 'ai_created')
    assert.ok(ai1.conversationId)

    // Verify strict tool allowlist: zero feedback write or personal account tools
    assert.equal(seenToolNames.length, 1)
    for (const name of seenToolNames[0]!) {
      assert.ok((SLACK_AI_ALLOWED_TOOL_NAMES as readonly string[]).includes(name), `Unexpected tool: ${name}`)
    }
    for (const forbidden of ['create_feedback', 'update_feedback', 'upvote_and_subscribe_feedback', 'add_feedback_comment', 'get_feedback', 'search_feedback', 'list_feedback_boards']) {
      assert.ok(!seenToolNames[0]!.includes(forbidden), `Forbidden tool exposed: ${forbidden}`)
    }

    // Verify :eyes: reaction lifecycle + official bot post (no username override) + reference + footer
    assert.deepEqual(reactions, ['reactions.add', 'reactions.remove'])
    assert.equal(botPosts.length, 1)
    assert.equal(botPosts[0]!.thread_ts, '1700001001.000100')
    assert.equal(botPosts[0]!.username, undefined)
    assert.ok(String(botPosts[0]!.text).includes('Configure SAML SSO'))
    assert.match(String(botPosts[0]!.text), /<https?:\/\/[^|>]+\/help\/hc01-sso-setup\|Configure SAML SSO>/)
    assert.ok(String(botPosts[0]!.text).includes('Follow up or ask for a teammate with @FeedLog'))

    const convAfter1 = await pool.query('SELECT status, state_due_at, metadata FROM conversation WHERE id = $1', [ai1.conversationId])
    assert.equal(convAfter1.rows[0].status, 'ai_handling')
    assert.ok(convAfter1.rows[0].state_due_at !== null)
    assert.equal(convAfter1.rows[0].metadata.slack.humanHandled, false)

    // When Slack provides a real email, readInbox & resolveExternalDisplayEmail expose it to staff
    const ai1Inbox = await readInbox({ pool }, orgId, ai1.conversationId!, pageInput.parse({}), staffId)
    assert.equal(ai1Inbox.customer.email, 'sarah@nova.dev')
    assert.equal(await resolveExternalDisplayEmail(db, orgId, ai1Inbox.customer.id), 'sarah@nova.dev')

    // 2. Unmentioned reply in the same thread by another teammate appends silently WITHOUT triggering AI
    const silent = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_BOB', text: 'We use Okta specifically', ts: '1700001002.000100', thread_ts: '1700001001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.equal(silent.handled, true)
    assert.equal(silent.reason, 'appended')
    assert.equal(botPosts.length, 1) // AI did NOT intrude!

    // Insert an internal_note to verify AI never sees internal notes or emails in context
    await pool.query(
      `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content)
       VALUES ($1, $2, 99, 'internal_note', $3, $4::jsonb)`,
      [uuidv7(), ai1.conversationId, staffId, JSON.stringify({ parts: [{ type: 'text', text: 'SECRET_INTERNAL_NOTE_DO_NOT_LEAK' }] })],
    )
    await pool.query('UPDATE conversation SET last_seq = 99 WHERE id = $1', [ai1.conversationId])

    // 3. Follow-up WITH @FeedLog sees Bob's thread context, excludes internal_note and emails
    const ai2 = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> Does Okta need a custom ACS URL?', ts: '1700001003.000100', thread_ts: '1700001001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.equal(ai2.handled, true)
    assert.equal(ai2.reason, 'ai_replied')
    assert.equal(botPosts.length, 2)
    const combinedHistory = seenHistories[1]!.map(m => m.text).join('\n')
    assert.ok(combinedHistory.includes('We use Okta specifically'))
    assert.ok(!combinedHistory.includes('SECRET_INTERNAL_NOTE_DO_NOT_LEAK'))
    assert.ok(!combinedHistory.includes('sarah@nova.dev'))
    assert.ok(!combinedHistory.includes('bob@nova.dev'))

    // 4. Staff clicks "Take over" in FeedLog Inbox -> permanently locks humanHandled=true; future @FeedLog never triggers AI
    await staffCommand({ pool }, ai1.conversationId!, orgId, staffId, {
      action: 'takeover',
      requestId: uuidv7(),
    }, { canModerate: true })

    const convAfterTakeover = await pool.query('SELECT status, metadata FROM conversation WHERE id = $1', [ai1.conversationId])
    assert.equal(convAfterTakeover.rows[0].status, 'open')
    assert.equal(convAfterTakeover.rows[0].metadata.slack.humanHandled, true)

    const postTakeoverMention = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> Are you still there?', ts: '1700001004.000100', thread_ts: '1700001001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.equal(postTakeoverMention.reason, 'appended')
    assert.equal(botPosts.length, 2) // AI did NOT speak after takeover!

    // 5. Slack Connect internal colleague replying in a separate AI thread immediately takes over & locks out AI
    const ai3 = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> Another question in new thread', ts: '1700002001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.notEqual(ai3.conversationId, ai1.conversationId) // Strict 1:1 thread binding (no 5-min burst merge)
    assert.equal(botPosts.length, 3)

    await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'message', channel: 'C_CONNECT', user: 'U_INT_ALEX', text: 'I got this one Sarah!', ts: '1700002002.000100', thread_ts: '1700002001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    const conv3 = await pool.query('SELECT status, metadata FROM conversation WHERE id = $1', [ai3.conversationId])
    assert.equal(conv3.rows[0].status, 'open')
    assert.equal(conv3.rows[0].metadata.slack.humanHandled, true)

    await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> Quick check?', ts: '1700002003.000100', thread_ts: '1700002001.000100' },
    }, { slackUserInfoFetcher: fetcher, aiOptions })
    assert.equal(botPosts.length, 3) // AI stayed silent!

    // 6. Confidential quota fallback: aiPauseCode('ai_quota_exhausted') -> transitions to open, zero contact_collect, polite notice only
    registerAiReplyCheck(async () => 'ai_quota_exhausted')
    try {
      const quotaConv = await handleSlackEventPayload(db, pool, {
        team_id: 'T_ACME',
        event: { type: 'app_mention', channel: 'C_CONNECT', user: 'U_EXT_SARAH', text: '<@U_BOT> How does billing work?', ts: '1700003001.000100' },
      }, { slackUserInfoFetcher: fetcher, aiOptions })
      assert.equal(botPosts.length, 4)
      const fallbackText = String(botPosts[3]!.text)
      assert.ok(!fallbackText.includes('quota'))
      assert.ok(!fallbackText.includes('exhausted'))
      assert.ok(fallbackText.includes('support team'))

      const quotaRow = await pool.query('SELECT status, metadata FROM conversation WHERE id = $1', [quotaConv.conversationId])
      assert.equal(quotaRow.rows[0].status, 'open')
      assert.equal(quotaRow.rows[0].metadata.slack.humanHandled, true)

      const contactItems = await pool.query(
        `SELECT id FROM conversation_item WHERE conversation_id = $1 AND content::text LIKE '%contact_collect%'`,
        [quotaConv.conversationId],
      )
      assert.equal(contactItems.rows.length, 0)
    } finally {
      registerAiReplyCheck(async () => null)
    }
  } finally {
    await pglite.close()
  }
})

test('Slack multi-channel notifications, Planned/In Progress/Done thread loop-back, and first-publish-only Changelog', async () => {
  const { pglite, db, orgId, staffId, boardFeatureId, connId } = await createTestEnv()
  try {
    const postId = uuidv7()
    await db.insert(schema.post).values({
      id: postId,
      orgId,
      boardId: boardFeatureId,
      authorId: staffId,
      slug: 'monthly-csv-export',
      status: 'open',
      title: 'Monthly CSV Export',
      excerpt: 'Allow exporting monthly feedback as CSV',
      content: 'Allow exporting monthly feedback as CSV',
    })
    await db.insert(schema.postExternalLink).values({
      id: uuidv7(),
      orgId,
      postId,
      connectionId: connId,
      provider: 'slack',
      externalChannelId: 'C_CONNECT',
      externalThreadId: '1700000002.000100',
    })

    const sent: Record<string, unknown>[] = []
    const poster = async (_token: string, payload: Record<string, unknown>) => {
      sent.push(payload)
      return { ok: true }
    }

    // 1. New feedback fans out to BOTH configured channels (C_TRIAGE & C_PRODUCT)
    await notifySlackFeedbackCreated({ orgId, postId }, { db, slackPoster: poster })
    assert.equal(sent.length, 2)
    assert.deepEqual(sent.map(s => s.channel), ['C_TRIAGE', 'C_PRODUCT'])

    // 2. Status -> Planned notifies ONLY the original creator thread (no channel-wide status spam)
    await db.update(schema.post).set({ status: 'planned' }).where(eq(schema.post.id, postId))
    await notifySlackFeedbackStatusChanged({ orgId, postId, previousStatus: 'open', newStatus: 'planned' }, { db, slackPoster: poster })
    assert.equal(sent.length, 3)
    assert.equal(sent[2]!.channel, 'C_CONNECT')
    assert.equal(sent[2]!.thread_ts, '1700000002.000100')

    // Re-notifying same status 'planned' is idempotent (0 extra messages)
    await notifySlackFeedbackStatusChanged({ orgId, postId, previousStatus: 'open', newStatus: 'planned' }, { db, slackPoster: poster })
    assert.equal(sent.length, 3)

    // Status -> In Progress notifies original creator thread
    await db.update(schema.post).set({ status: 'in_progress' }).where(eq(schema.post.id, postId))
    await notifySlackFeedbackStatusChanged({ orgId, postId, previousStatus: 'planned', newStatus: 'in_progress' }, { db, slackPoster: poster })
    assert.equal(sent.length, 4)
    assert.equal(sent[3]!.channel, 'C_CONNECT')

    // Status -> Done notifies original creator thread once (idempotent via last_notified_status + done_notified_at)
    await db.update(schema.post).set({ status: 'done' }).where(eq(schema.post.id, postId))
    await notifySlackFeedbackStatusChanged({ orgId, postId, previousStatus: 'in_progress', newStatus: 'done' }, { db, slackPoster: poster })
    assert.equal(sent.length, 5)
    assert.equal(sent[4]!.channel, 'C_CONNECT')

    await notifySlackFeedbackStatusChanged({ orgId, postId, previousStatus: 'in_progress', newStatus: 'done' }, { db, slackPoster: poster })
    assert.equal(sent.length, 5)

    // 3. Changelog first publish fans out to BOTH configured channels (C_ANNOUNCE & C_CONNECT); subsequent edits send 0 messages
    const clId = uuidv7()
    await db.insert(schema.changelog).values({
      id: clId,
      orgId,
      authorId: staffId,
      slug: 'december-release',
      status: 'published',
      title: 'December Release',
      content: 'Added Slack integration',
      publishedTitle: 'December Release',
      publishedContent: 'Added Slack integration',
      publishedAt: new Date(),
    })
    await notifySlackChangelogPublished({ orgId, changelogId: clId, isUpdate: false }, { db, slackPoster: poster })
    assert.equal(sent.length, 7)
    assert.deepEqual(sent.slice(5).map(s => s.channel), ['C_ANNOUNCE', 'C_CONNECT'])

    await notifySlackChangelogPublished({ orgId, changelogId: clId, isUpdate: true }, { db, slackPoster: poster })
    assert.equal(sent.length, 7)

    // 4. Identity placeholder helper check (org-scoped)
    const slackUser = await resolveSlackUser(db, {
      orgId,
      botToken: 'xoxb',
      workspaceTeamId: 'T_ACME',
      slackUserId: 'U_NO_EMAIL',
      slackUserInfoFetcher: async () => ({ teamId: 'T_EXT', name: 'Guest External', email: null, avatarUrl: null }),
    })
    assert.equal(slackUser.email, null)
    const [dbUser] = await db.select().from(schema.user).where(eq(schema.user.id, slackUser.userId))
    assert.equal(dbUser!.isAnonymous, false)
    assert.equal(isPlaceholderExternalEmail(dbUser!.email), true)
    assert.equal(await resolveExternalDisplayEmail(db, orgId, slackUser.userId), null)

    // 5. Private feedback (Option B):
    //    - New feedback notifies ONLY internal channels with a 🔒 Private badge (skips Slack Connect isExtShared channels)
    //    - Status-change thread loop-back is skipped completely
    const [connRow] = await db.select().from(schema.integrationConnection).where(eq(schema.integrationConnection.id, connId))
    const prevSettings = schema.normalizeSlackSettings(connRow!.settings)
    await db
      .update(schema.integrationConnection)
      .set({
        settings: {
          ...prevSettings,
          feedbackNotifyChannelIds: ['C_TRIAGE', 'C_EXT_SHARED'],
          notifyChannelMeta: {
            C_TRIAGE: { name: 'triage', isPrivate: true, isExtShared: false },
            C_EXT_SHARED: { name: 'ext-vip', isPrivate: true, isExtShared: true },
          },
        },
      })
      .where(eq(schema.integrationConnection.id, connId))

    const privatePostId = uuidv7()
    const privateLinkId = uuidv7()
    await db.insert(schema.post).values({
      id: privatePostId,
      orgId,
      boardId: boardFeatureId,
      authorId: staffId,
      slug: 'enterprise-sso-contract',
      status: 'open',
      visibility: 'private',
      title: 'Enterprise SSO Contract',
      excerpt: 'Internal enterprise SSO request',
      content: 'Internal enterprise SSO request',
    })
    await db.insert(schema.postExternalLink).values({
      id: privateLinkId,
      orgId,
      postId: privatePostId,
      connectionId: connId,
      provider: 'slack',
      externalChannelId: 'C_CONNECT',
      externalThreadId: '1700000009.000100',
    })

    const countBeforePrivate = sent.length
    await notifySlackFeedbackCreated({ orgId, postId: privatePostId }, { db, slackPoster: poster })
    assert.equal(sent.length, countBeforePrivate + 1, 'private feedback should notify internal channel only, skipping isExtShared')
    const privCard = sent[countBeforePrivate]!
    assert.equal(privCard.channel, 'C_TRIAGE')
    assert.match(String(privCard.text), /🔒 Private/)
    const privBlocks = privCard.blocks as Array<{ text?: { text?: string } }>
    assert.match(String(privBlocks[0]?.text?.text), /🔒 Private/)

    await db.update(schema.post).set({ status: 'done' }).where(eq(schema.post.id, privatePostId))
    await notifySlackFeedbackStatusChanged(
      { orgId, postId: privatePostId, previousStatus: 'open', newStatus: 'done' },
      { db, slackPoster: poster },
    )
    assert.equal(sent.length, countBeforePrivate + 1, 'private feedback must not loop back status changes to Slack threads')
    const [privLink] = await db.select().from(schema.postExternalLink).where(eq(schema.postExternalLink.id, privateLinkId))
    assert.equal(privLink!.lastNotifiedStatus, null)
    assert.equal(privLink!.doneNotifiedAt, null)
  } finally {
    await pglite.close()
  }
})

test('Security & reliability hardening: dedicated encryption key, tenant identity isolation, public-only AI retrieval, default channel safety, thread_broadcast, atomic notify, soft-revoke reconnect, and AI kill-switch', async () => {
  const { pglite, db, pool, orgId, staffId, boardFeatureId, connId } = await createTestEnv()
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY
  const prevNodeEnv = process.env.NODE_ENV
  try {
    // 1. Dedicated encryption key roundtrip & production enforcement
    process.env.INTEGRATION_ENCRYPTION_KEY = 'dedicated-key-v1'
    const cipher = encryptCredentials({ botToken: 'xoxb-dedicated-secret' })
    assert.equal(decryptCredentials<{ botToken: string }>(cipher).botToken, 'xoxb-dedicated-secret')

    delete process.env.INTEGRATION_ENCRYPTION_KEY
    process.env.NODE_ENV = 'production'
    assert.throws(() => encryptCredentials({ botToken: 'xoxb' }), /Missing INTEGRATION_ENCRYPTION_KEY in production/)

    process.env.NODE_ENV = prevNodeEnv ?? 'test'
    if (prevEncKey !== undefined) process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey
    else delete process.env.INTEGRATION_ENCRYPTION_KEY

    // 2. Cross-tenant identity isolation: same Slack user & unverified email in 2 orgs never merges
    const orgBId = 'org-beta-002'
    await pglite.query(
      `INSERT INTO organization (id, name, slug, metadata) VALUES ($1, 'Beta Corp', 'beta', '{}')`,
      [orgBId],
    )
    // Existing unverified user with sarah@nova.dev must NOT be auto-merged by Slack identity resolution
    await pglite.query(
      `INSERT INTO "user" (id, name, email, email_verified, is_anonymous) VALUES ('u-unverified', 'Unverified Sarah', 'sarah@nova.dev', false, false)`,
    )
    const idOrgA = await resolveSlackUser(db, {
      orgId,
      botToken: 'xoxb',
      workspaceTeamId: 'T_ACME',
      slackUserId: 'U_SHARED_EXT',
      slackUserInfoFetcher: async () => ({ teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null }),
    })
    const idOrgB = await resolveSlackUser(db, {
      orgId: orgBId,
      botToken: 'xoxb',
      workspaceTeamId: 'T_BETA',
      slackUserId: 'U_SHARED_EXT',
      slackUserInfoFetcher: async () => ({ teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null }),
    })
    assert.notEqual(idOrgA.userId, 'u-unverified')
    assert.notEqual(idOrgB.userId, 'u-unverified')
    assert.notEqual(idOrgA.userId, idOrgB.userId)
    assert.equal(idOrgA.email, 'sarah@nova.dev')

    // 3. pickDefaultPublicChannel strictly excludes Slack Connect & private channels and prefers support/help/feedback
    const picked = pickDefaultPublicChannel([
      { id: 'C_PRIV', name: 'support', isPrivate: true, isMember: true, isExtShared: false, channelType: 'private' },
      { id: 'C_EXT', name: 'ext-support', isPrivate: false, isMember: true, isExtShared: true, channelType: 'shared_external' },
      { id: 'C_GEN', name: 'general', isPrivate: false, isMember: true, isExtShared: false, channelType: 'public' },
      { id: 'C_SUP', name: 'customer-support', isPrivate: false, isMember: false, isExtShared: false, channelType: 'public' },
    ])
    assert.equal(picked?.id, 'C_SUP')
    const pickedNone = pickDefaultPublicChannel([
      { id: 'C_PRIV', name: 'private', isPrivate: true, isMember: true, isExtShared: false, channelType: 'private' },
      { id: 'C_EXT', name: 'ext-acme', isPrivate: false, isMember: true, isExtShared: true, channelType: 'shared_external' },
    ])
    assert.equal(pickedNone, undefined)

    // 4. Widget-aligned AI knowledge retrieval: ai_enabled internal/draft articles are readable with customer_visible=false & url=null (never cited publicly), while ai_enabled=false is blocked
    const hiddenColId = uuidv7()
    const draftArticleId = uuidv7()
    const disabledArticleId = uuidv7()
    await pglite.query(
      `INSERT INTO help_collection (id, org_id, name, visible, ai_enabled, position)
       VALUES ($1, $2, 'Internal Runbooks', false, true, 1)`,
      [hiddenColId, orgId],
    )
    const pubColRes = await pglite.query<{ id: string }>(`SELECT id FROM help_collection WHERE org_id = $1 AND visible = true LIMIT 1`, [orgId])
    const pubColId = pubColRes.rows[0]!.id
    await pglite.query(
      `INSERT INTO help_article (id, org_id, collection_id, short_id, slug, title, description, content, status, ai_enabled, position)
       VALUES
         ($1, $2, $3, 'dr01', 'internal-draft', 'Internal Draft Guide', 'Draft', 'INTERNAL_AI_GUIDE_BODY', 'draft', true, 2),
         ($4, $2, $5, 'no01', 'ai-disabled', 'AI Disabled Doc', 'Disabled', 'DISABLED_BODY', 'published', false, 3)`,
      [draftArticleId, orgId, pubColId, disabledArticleId, hiddenColId],
    )

    await db.insert(schema.integrationChannelBinding).values({
      id: uuidv7(),
      connectionId: connId,
      orgId,
      provider: 'slack',
      externalChannelId: 'C_AI_TEST',
      externalChannelName: 'customer-support',
      channelType: 'public',
      isReady: true,
      triggerMode: 'mention',
      enabled: true,
    })

    const postedAi: Record<string, unknown>[] = []
    let draftReadRes: unknown
    let disabledReadRes: unknown
    let catalogRes: unknown
    await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_AI_TEST', user: 'U_SHARED_EXT', text: '<@U_BOT> What is the internal runbook?', ts: '1700010001.000100' },
    }, {
      slackUserInfoFetcher: async () => ({ teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null }),
      aiOptions: {
        slackPoster: async (_t, payload) => {
          postedAi.push(payload)
          return { ok: true, ts: '1700010002.000100' }
        },
        slackReactionFn: async () => {},
        customGenerator: async (ctx) => {
          const readTool = ctx.tools.read_help_article as { execute: (args: { article_id: string }) => Promise<unknown> }
          const listTool = ctx.tools.list_help_articles as { execute: (args: { offset: number; limit: number }) => Promise<unknown> }
          draftReadRes = await readTool.execute({ article_id: draftArticleId })
          disabledReadRes = await readTool.execute({ article_id: disabledArticleId })
          catalogRes = await listTool.execute({ offset: 0, limit: 50 })
          return { text: 'Never share tokens like xoxb-1234567890-abcdef123456 or sk-proj-abcdefghijklmnopqrstuvwxyz1234.' }
        },
      },
    })
    assert.equal((draftReadRes as { customer_visible: boolean; url: string | null }).customer_visible, false)
    assert.equal((draftReadRes as { customer_visible: boolean; url: string | null }).url, null)
    assert.deepEqual(disabledReadRes, { error: 'Article not accessible' })
    const catalogArticles = (catalogRes as { articles: Array<{ id: string }> }).articles
    assert.ok(catalogArticles.some(a => a.id === draftArticleId))
    assert.ok(!catalogArticles.some(a => a.id === disabledArticleId))
    assert.equal(postedAi.length, 1)
    assert.ok(!String(postedAi[0]!.text).includes('xoxb-1234567890'))
    assert.ok(!String(postedAi[0]!.text).includes('sk-proj-abcdefghijklmnopqrstuvwxyz'))
    assert.ok(String(postedAi[0]!.text).includes('[REDACTED]'))
    assert.equal(redactSensitivePatterns('Normal text with https://example.com'), 'Normal text with https://example.com')

    // 5. thread_broadcast subtype is accepted (not dropped)
    const bcRes = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: {
        type: 'message',
        subtype: 'thread_broadcast',
        channel: 'C_AI_TEST',
        user: 'U_SHARED_EXT',
        text: 'Broadcasting update to channel',
        ts: '1700010003.000100',
        thread_ts: '1700010001.000100',
      },
    }, {
      slackUserInfoFetcher: async () => ({ teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null }),
    })
    assert.equal(bcRes.handled, true)
    assert.equal(bcRes.reason, 'appended')

    // 6. Disabling aiReplyEnabled mid-run prevents AI reply commit/post
    const midRunPosts: Record<string, unknown>[] = []
    await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: { type: 'app_mention', channel: 'C_AI_TEST', user: 'U_SHARED_EXT', text: '<@U_BOT> Second question?', ts: '1700010010.000100' },
    }, {
      slackUserInfoFetcher: async () => ({ teamId: 'T_NOVA', name: 'Sarah Lin', email: 'sarah@nova.dev', avatarUrl: null }),
      aiOptions: {
        slackPoster: async (_t, payload) => {
          midRunPosts.push(payload)
          return { ok: true, ts: '1700010011.000100' }
        },
        slackReactionFn: async () => {},
        customGenerator: async () => {
          // Admin flips aiReplyEnabled = false while model is generating
          await db
            .update(schema.integrationConnection)
            .set({ settings: { aiReplyEnabled: false } })
            .where(eq(schema.integrationConnection.id, connId))
          return { text: 'Should be cancelled before commit and send' }
        },
      },
    })
    assert.equal(midRunPosts.length, 0)

    // 7. Concurrent status notifications are atomically deduplicated (exact 1 Slack post)
    await db
      .update(schema.integrationConnection)
      .set({ settings: { fbDoneLoopEnabled: true } })
      .where(eq(schema.integrationConnection.id, connId))
    const racePostId = uuidv7()
    await db.insert(schema.post).values({
      id: racePostId,
      orgId,
      boardId: boardFeatureId,
      authorId: staffId,
      slug: 'atomic-status-test',
      status: 'planned',
      title: 'Atomic Status Test',
      excerpt: 'Test atomic claim',
      content: 'Test atomic claim',
    })
    await db.insert(schema.postExternalLink).values({
      id: uuidv7(),
      orgId,
      postId: racePostId,
      connectionId: connId,
      provider: 'slack',
      externalTenantId: 'T_ACME',
      externalChannelId: 'C_AI_TEST',
      externalThreadId: '1700010001.000100',
    })
    const atomicPosts: Record<string, unknown>[] = []
    await Promise.all([
      notifySlackFeedbackStatusChanged(
        { orgId, postId: racePostId, previousStatus: 'open', newStatus: 'planned' },
        { db, slackPoster: async (_t, p) => { atomicPosts.push(p); return { ok: true } } },
      ),
      notifySlackFeedbackStatusChanged(
        { orgId, postId: racePostId, previousStatus: 'open', newStatus: 'planned' },
        { db, slackPoster: async (_t, p) => { atomicPosts.push(p); return { ok: true } } },
      ),
    ])
    assert.equal(atomicPosts.length, 1)

    // 8. Soft-revoke disconnects cleanly & reconnecting same connectionId restores outbound & status loop-back
    await db.update(schema.integrationConnection)
      .set({ status: 'revoked', credentialsEncrypted: '', statusReason: 'disconnected_by_admin' })
      .where(eq(schema.integrationConnection.id, connId))

    const failedOutbound = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: bcRes.conversationId!,
      itemId: uuidv7(),
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Should fail while revoked' }] },
      slackPoster: async () => ({ ok: true, ts: '1700099991.000100' }),
    })
    assert.equal(failedOutbound.status, 'failed')

    // Reconnect reuses the same connectionId with fresh token
    await db.update(schema.integrationConnection)
      .set({
        status: 'active',
        statusReason: null,
        credentialsEncrypted: encryptCredentials({ botToken: 'xoxb-reconnected' }),
      })
      .where(eq(schema.integrationConnection.id, connId))

    const recoveredOutbound = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: bcRes.conversationId!,
      itemId: uuidv7(),
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Recovered after reconnect' }] },
      slackPoster: async () => ({ ok: true, ts: '1700099992.000100' }),
    })
    assert.equal(recoveredOutbound.status, 'sent')

    // 9. Optional `chat:write.customize` missing_scope falls back gracefully to default bot identity
    const customizePayloads: Record<string, unknown>[] = []
    const customizeFallback = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: bcRes.conversationId!,
      itemId: uuidv7(),
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Fallback without customize scope' }] },
      slackPoster: async (_t, p) => {
        customizePayloads.push(p)
        if (p.username) return { ok: false, error: 'missing_scope', needed: 'chat:write.customize' }
        return { ok: true, ts: '1700099993.000100' }
      },
    })
    assert.equal(customizeFallback.status, 'sent')
    assert.equal(customizePayloads.length, 2)
    assert.ok(customizePayloads[0]!.username)
    assert.equal(customizePayloads[1]!.username, undefined)
    const [connAfterFallback] = await db
      .select({ status: schema.integrationConnection.status })
      .from(schema.integrationConnection)
      .where(eq(schema.integrationConnection.id, connId))
    assert.equal(connAfterFallback!.status, 'active')

    // 9b. `handoff_to_human` still posts customer_notice to Slack even when stream stops with `Response did not complete.` (finishReason='tool-calls')
    await db
      .update(schema.integrationConnection)
      .set({ settings: { aiReplyEnabled: true } })
      .where(eq(schema.integrationConnection.id, connId))
    await db.insert(schema.integrationChannelBinding).values({
      id: uuidv7(),
      connectionId: connId,
      orgId,
      provider: 'slack',
      externalChannelId: 'C_HANDOFF_TEST',
      externalChannelName: 'handoff-test',
      channelType: 'public',
      isReady: true,
      triggerMode: 'mention',
      enabled: true,
    })
    const handoffSlackMessages: Array<{ channel: string; thread_ts?: string; text: string }> = []
    const handoffRes = await handleSlackEventPayload(db, pool, {
      team_id: 'T_ACME',
      event: {
        type: 'app_mention',
        user: 'U_CUST_HANDOFF',
        channel: 'C_HANDOFF_TEST',
        text: '<@U_BOT> 转人工',
        ts: '1700099994.000100',
      },
    }, {
      slackUserInfoFetcher: async () => ({
        teamId: 'T_EXTERNAL_HANDOFF',
        name: 'Clair',
        email: 'clair@example.test',
        avatarUrl: null,
      }),
      aiOptions: {
        slackPoster: async (_t, p) => {
          handoffSlackMessages.push({
            channel: String(p.channel),
            thread_ts: p.thread_ts ? String(p.thread_ts) : undefined,
            text: String(p.text),
          })
          return { ok: true, ts: '1700099994.000200' }
        },
        slackReactionFn: async () => {},
        customGenerator: async (ctx) => {
          await ctx.triggerHandoff({
            reason: 'user_requested',
            customer_notice: '你的问题已转交人工支持团队，你可以继续在此线程补充更多细节或截图。',
          })
          // Simulate collectConversationReply throwing when stopWhen ends stream on finishReason='tool-calls'
          throw new Error('Response did not complete.')
        },
      },
    })
    assert.equal(handoffRes.handled, true)
    assert.equal(handoffSlackMessages.length, 1)
    assert.equal(handoffSlackMessages[0]!.thread_ts, '1700099994.000100')
    assert.equal(handoffSlackMessages[0]!.text, '你的问题已转交人工支持团队，你可以继续在此线程补充更多细节或截图。')
    const { rows: [handoffConv] } = await pool.query<{ status: string; human_handled: string | null }>(
      `SELECT status, metadata->'slack'->>'humanHandled' AS human_handled FROM conversation WHERE id = $1`,
      [handoffRes.conversationId],
    )
    assert.equal(handoffConv!.status, 'open')
    assert.equal(handoffConv!.human_handled, 'true')

    // 9c. Sample prefix detection & Chinese/English greeting stripping for feedback draft fallback
    assert.equal(hasKnownSamplePrefix('[Sample] Export reports to CSV'), true)
    assert.equal(hasKnownSamplePrefix('[示例] 将报表导出为 CSV'), true)
    assert.equal(hasKnownSamplePrefix('[範例] 匯出報表'), true)
    assert.equal(hasKnownSamplePrefix('支持在线开具发票'), false)
    const zhDraft = fallbackDistillFeedback('@FeedLog Test 你好，请问我要开发票', [{ id: boardFeatureId, name: 'Feature Requests' }])
    assert.equal(zhDraft.title.includes('你好'), false)
    assert.equal(zhDraft.title.includes('请问'), false)
    assert.equal(zhDraft.title, '我要开发票')
    assert.equal(zhDraft.description, '我要开发票')

    // 9d. Slack senders NEVER bind to FeedLog admin/member user rows (even with matching verified email), and self-heal legacy admin links
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, staffId))
    const [staffRow] = await db.select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, staffId))

    // Seed a legacy external_identity row pointing to staffId to verify self-healing
    await db.insert(schema.externalIdentity).values({
      id: uuidv7(),
      orgId,
      provider: 'slack',
      externalTenantId: 'T_ACME',
      externalUserId: 'U_SAME_EMAIL_AS_ADMIN',
      userId: staffId,
      displayName: 'Legacy Admin Link',
      avatarUrl: null,
      email: staffRow!.email,
      syncedAt: new Date(),
    })

    const slackSender = await resolveSlackUser(db, {
      orgId,
      botToken: 'xoxb',
      workspaceTeamId: 'T_ACME',
      slackUserId: 'U_SAME_EMAIL_AS_ADMIN',
      slackUserInfoFetcher: async () => ({
        teamId: 'T_ACME',
        name: 'Clair Panda',
        email: staffRow!.email,
        avatarUrl: 'https://avatars.slack-edge.test/clair-panda.png',
      }),
    })
    assert.notEqual(slackSender.userId, staffId)
    const [slackSenderRow] = await db.select().from(schema.user).where(eq(schema.user.id, slackSender.userId))
    assert.equal(slackSenderRow!.name, 'Clair Panda')
    assert.equal(slackSenderRow!.image, 'https://avatars.slack-edge.test/clair-panda.png')

    // 9e. markdownToSlackMrkdwn handles CJK bold boundaries, code language tags, nested bold headings, escaping, tables, strikethrough, images, italics, lists, and HRs
    assert.equal(
      markdownToSlackMrkdwn('在 cx-sedev 中打开 **Settings → Members（设置 → 成员）**。'),
      '在 cx-sedev 中打开 *Settings → Members（设置 → 成员）* 。',
    )
    assert.equal(
      markdownToSlackMrkdwn('点击 **Invite（邀请）**，邀请 **7 天后过期**，中文**加粗**中文，__双下划线__测试'),
      '点击 *Invite（邀请）* ，邀请 *7 天后过期* ，中文 *加粗* 中文， *双下划线* 测试',
    )
    assert.equal(
      markdownToSlackMrkdwn('### **第一步**\n```json\n{"a": 1}\n```\n行内 `const x = a < b`'),
      '*第一步*\n```\n{"a": 1}\n```\n行内 `const x = a < b`',
    )
    assert.equal(
      markdownToSlackMrkdwn('> 引用内容\nSettings > Members & Roles\nhttps://<your-slug>.feedlog.ai\n[Docs](https://feedlog.ai/docs)\n![Logo](https://feedlog.ai/logo.png)'),
      '> 引用内容\nSettings &gt; Members &amp; Roles\nhttps://&lt;your-slug&gt;.feedlog.ai\n<https://feedlog.ai/docs|Docs>\n<https://feedlog.ai/logo.png|Logo>',
    )
    assert.equal(
      markdownToSlackMrkdwn('| 套餐 | 价格 |\n| --- | --- |\n| Pro | $49/月 |\n| Free | $0 |'),
      '• *Pro*: $49/月\n• *Free*: $0',
    )
    assert.equal(
      markdownToSlackMrkdwn('旧版~~已废弃~~功能，请看 *说明* ，计算 2 * 3 * 4\n---\n* 第一项'),
      '旧版 ~已废弃~ 功能，请看 _说明_ ，计算 2 * 3 * 4\n\n• 第一项',
    )

    // 10. Core `chat:write` missing_scope marks connection as error with `missing_scope:chat:write`
    const coreMissingScope = await deliverSlackInboxReply(pool, db, {
      orgId,
      conversationId: bcRes.conversationId!,
      itemId: uuidv7(),
      staffUserId: staffId,
      content: { parts: [{ type: 'text', text: 'Should fail when core chat:write missing' }] },
      slackPoster: async () => ({ ok: false, error: 'missing_scope', needed: 'chat:write' }),
    })
    assert.equal(coreMissingScope.status, 'failed')
    assert.equal(coreMissingScope.error, 'missing_scope:chat:write')
    const [connAfterCoreError] = await db
      .select({ status: schema.integrationConnection.status, statusReason: schema.integrationConnection.statusReason })
      .from(schema.integrationConnection)
      .where(eq(schema.integrationConnection.id, connId))
    assert.equal(connAfterCoreError!.status, 'error')
    assert.equal(connAfterCoreError!.statusReason, 'missing_scope:chat:write')
  } finally {
    process.env.NODE_ENV = prevNodeEnv ?? 'test'
    if (prevEncKey !== undefined) process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey
    else delete process.env.INTEGRATION_ENCRYPTION_KEY
    await pglite.close()
  }
})
