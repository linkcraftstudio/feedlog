import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { uuidv7 } from 'uuidv7'
import type { Pool, PoolClient } from 'pg'
import { publicItem, type Actor, type AgentRuntime } from '../server/lib/agent/runtime'
import { completeRun, startRun } from '../server/lib/agent/conversations'
import { readConversationContext } from '../server/lib/agent/conversation-context'
import {
  addInternalNote,
  batchStaffCommand,
  handoff,
  releaseMemberInboxAssignments,
  staffCommand,
  type InboxRuntime,
} from '../server/lib/inbox/service'
import { listConversations, listInboxMembers, listMentions, readInbox } from '../server/lib/inbox/queries'
import { inboxSummary } from '../server/lib/inbox/unread'
import { inboxTick } from '../server/lib/inbox/tick'
import { chatInput } from '../shared/agent/content'
import { batchActionInput, listInput, mentionsInput, noteInput, pageInput } from '../shared/inbox/schemas'

const errorCode = (code: string) => (error: unknown) => (error as { data?: { code?: string } })?.data?.code === code

function createPgPoolAdapter(db: PGlite): Pool {
  // Serialize PGlite transactions because PGlite is a single-connection embedded instance.
  let queue: Promise<void> = Promise.resolve()
  const runQuery = async (sql: string, params?: unknown[]) => {
    const res = await db.query(sql, params)
    return { ...res, rowCount: res.rows.length || res.affectedRows || 0 }
  }
  const pool = {
    query: runQuery,
    connect: async () => {
      let releaseLock!: () => void
      const prev = queue
      queue = new Promise<void>((resolveLock) => {
        releaseLock = resolveLock
      })
      await prev
      let released = false
      const client = {
        query: runQuery,
        release: () => {
          if (!released) {
            released = true
            releaseLock()
          }
        },
      }
      return client as unknown as PoolClient
    },
    end: () => db.close(),
  }
  return pool as unknown as Pool
}

async function setupBaseSchema(db: PGlite) {
  await db.exec(`
    CREATE TABLE "user" (
      id text PRIMARY KEY,
      name text,
      email text,
      image text,
      locale varchar(16),
      is_anonymous boolean DEFAULT false,
      banned boolean DEFAULT false
    );
    CREATE TABLE organization (
      id text PRIMARY KEY,
      name text NOT NULL,
      slug text NOT NULL,
      metadata text
    );
    CREATE TABLE member (
      id text PRIMARY KEY,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      role text NOT NULL,
      suspended_at timestamp,
      suspended_reason text,
      created_at timestamp DEFAULT now() NOT NULL
    );
    CREATE TABLE conversation (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      user_id text NOT NULL,
      status text NOT NULL DEFAULT 'ai_handling',
      priority smallint NOT NULL DEFAULT 0,
      state_due_at timestamptz,
      title varchar(200),
      preview_text text,
      last_message_at timestamptz NOT NULL DEFAULT now(),
      unread boolean NOT NULL DEFAULT false,
      customer_read_seq bigint NOT NULL DEFAULT 0,
      last_seq bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE message (
      id uuid PRIMARY KEY,
      conversation_id uuid NOT NULL
    );
    CREATE TABLE conversation_item (
      id text PRIMARY KEY,
      conversation_id uuid NOT NULL REFERENCES conversation(id),
      seq bigint NOT NULL,
      author_type text NOT NULL,
      author_user_id text REFERENCES "user"(id),
      content jsonb NOT NULL,
      request_hash text,
      context jsonb,
      agent_run_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT item_author CHECK (
        (author_type = 'customer' AND author_user_id IS NOT NULL AND agent_run_id IS NULL) OR
        (author_type = 'agent' AND author_user_id IS NULL AND agent_run_id IS NOT NULL AND context IS NULL) OR
        (author_type = 'staff' AND author_user_id IS NOT NULL AND agent_run_id IS NULL AND context IS NULL) OR
        (author_type = 'system' AND agent_run_id IS NULL AND context IS NULL)
      )
    );
    CREATE TABLE agent_run (
      id uuid PRIMARY KEY,
      conversation_id uuid NOT NULL REFERENCES conversation(id),
      trigger_item_id text NOT NULL REFERENCES conversation_item(id),
      idempotency_key text NOT NULL,
      status text NOT NULL DEFAULT 'running',
      usage jsonb,
      error text,
      started_at timestamptz NOT NULL DEFAULT now(),
      deadline_at timestamptz NOT NULL,
      finished_at timestamptz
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
    CREATE UNIQUE INDEX scheduled_task_reference ON scheduled_task(kind, ref_id) WHERE item_id IS NULL;
    CREATE UNIQUE INDEX scheduled_task_reply ON scheduled_task(item_id) WHERE kind = 'inbox_email';
    CREATE TABLE member_preference (
      member_id text PRIMARY KEY,
      locale varchar(16),
      handoff_email boolean NOT NULL DEFAULT true
    );
    CREATE TABLE delay_message (
      id uuid PRIMARY KEY,
      expect_at timestamptz NOT NULL,
      status text NOT NULL DEFAULT 'scheduled',
      sent_at timestamptz NOT NULL,
      fired_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE mastra_messages (
      id text PRIMARY KEY,
      thread_id text NOT NULL,
      "resourceId" text NOT NULL,
      content text NOT NULL
    );
  `)
}

async function applyMigration0023(db: PGlite) {
  const sqlPath = resolve(process.cwd(), 'server/db/migrations/0023_inbox_collaboration.sql')
  const raw = readFileSync(sqlPath, 'utf8')
  for (const statement of raw.split('--> statement-breakpoint')) {
    const trimmed = statement.trim()
    if (trimmed) await db.exec(trimmed)
  }
}

async function createEnv() {
  const db = new PGlite()
  await setupBaseSchema(db)
  await applyMigration0023(db)
  const pool = createPgPoolAdapter(db)
  const runtime = { pool } as unknown as AgentRuntime & InboxRuntime

  const orgId = `org-${uuidv7()}`
  const ownerId = `owner-${uuidv7()}`
  const managerId = `manager-${uuidv7()}`
  const contribId = `contrib-${uuidv7()}`
  const suspendedId = `suspended-${uuidv7()}`
  const customerId = `cust-${uuidv7()}`

  await db.query('INSERT INTO organization (id, name, slug) VALUES ($1, $1, $1)', [orgId])
  await db.query(
    `INSERT INTO "user" (id, name, email) VALUES
      ($1, 'CC', 'cc@example.com'),
      ($2, 'Mia', 'mia@example.com'),
      ($3, 'Leo', 'leo@example.com'),
      ($4, 'Sam', 'sam@example.com'),
      ($5, 'Elena', 'elena@acme.io')`,
    [ownerId, managerId, contribId, suspendedId, customerId],
  )
  await db.query(
    `INSERT INTO member (id, organization_id, user_id, role, suspended_at) VALUES
      ($1, $5, $1, 'owner', NULL),
      ($2, $5, $2, 'manager', NULL),
      ($3, $5, $3, 'contributor', NULL),
      ($4, $5, $4, 'contributor', now())`,
    [ownerId, managerId, contribId, suspendedId, orgId],
  )

  const actor = { orgId, customerId, retentionDays: 30 } as Actor

  const startCustomerConv = async (text = 'Need help with SSO') => {
    const id = uuidv7()
    const run = await startRun(
      runtime,
      id,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text }] } },
      }),
    )
    return { id, run }
  }

  return { db, pool, runtime, orgId, ownerId, managerId, contribId, suspendedId, customerId, actor, startCustomerConv }
}

test('0023 zero-backfill migration keeps historical rows intact, sortable, operable, and snoozed wakeable', async () => {
  const db = new PGlite()
  try {
    await setupBaseSchema(db)
    const orgId = 'org-mig'
    const activeStaff = 'staff-active'
    const customer = 'cust-1'
    await db.query('INSERT INTO organization VALUES ($1, $1, $1)', [orgId])
    await db.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'Active', 'a@x.com'), ($2, 'Cust', 'c@x.com')`,
      [activeStaff, customer],
    )
    await db.query(
      `INSERT INTO member (id, organization_id, user_id, role, suspended_at) VALUES ('m1', $1, $2, 'manager', NULL)`,
      [orgId, activeStaff],
    )

    const cOldOpen = uuidv7()
    const cNewOpen = uuidv7()
    const cPending = uuidv7()
    const cSnoozedManual = uuidv7()
    const cSnoozedTick = uuidv7()
    const t1 = new Date(Date.now() - 4 * 3600_000).toISOString()
    const t2 = new Date(Date.now() - 3 * 3600_000).toISOString()
    const t3 = new Date(Date.now() - 2 * 3600_000).toISOString()
    const t4 = new Date(Date.now() - 1 * 3600_000).toISOString()
    const dueFuture = new Date(Date.now() + 3600_000).toISOString()
    const duePast = new Date(Date.now() - 60_000).toISOString()

    await db.query(
      `INSERT INTO conversation (id, org_id, user_id, status, state_due_at, last_message_at, last_seq) VALUES
        ($1, $6, $7, 'open', NULL, $8, 1),
        ($2, $6, $7, 'open', NULL, $9, 1),
        ($3, $6, $7, 'pending', $12, $10, 1),
        ($4, $6, $7, 'snoozed', $12, $11, 1),
        ($5, $6, $7, 'snoozed', $13, $11, 1)`,
      [cOldOpen, cNewOpen, cPending, cSnoozedManual, cSnoozedTick, orgId, customer, t1, t2, t3, t4, dueFuture, duePast],
    )
    for (const cid of [cOldOpen, cNewOpen, cPending, cSnoozedManual, cSnoozedTick]) {
      await db.query(
        `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content)
         VALUES ($1, $2, 1, 'customer', $3, '{"parts":[{"type":"text","text":"hi"}]}')`,
        [uuidv7(), cid, customer],
      )
    }
    await db.query(
      `INSERT INTO scheduled_task (id, schedule_at, status, kind, ref_id) VALUES
        ($1, $2, 'pending', 'inbox_due', $3),
        ($4, $5, 'pending', 'inbox_due', $6)`,
      [uuidv7(), dueFuture, cSnoozedManual, uuidv7(), duePast, cSnoozedTick],
    )

    // Apply pure-DDL 0023 migration (zero data UPDATEs)
    await applyMigration0023(db)

    // Verify zero backfill happened: new columns remain NULL on pre-existing rows
    const rawRows = (await db.query('SELECT id, assignee_user_id, staff_activity_at, waiting_since FROM conversation')).rows as {
      id: string
      assignee_user_id: string | null
      staff_activity_at: Date | null
      waiting_since: Date | null
    }[]
    for (const r of rawRows) {
      assert.equal(r.assignee_user_id, null)
      assert.equal(r.staff_activity_at, null)
      assert.equal(r.waiting_since, null)
    }

    const pool = createPgPoolAdapter(db)
    const runtime: InboxRuntime = { pool }

    // 1. All queue sorts historical rows in exact last_message_at DESC order via COALESCE
    const allList = await listConversations(runtime, orgId, listInput.parse({ queue: 'all', status: 'all' }), activeStaff)
    assert.equal(allList.items.length, 5)
    assert.equal(allList.items[allList.items.length - 1]!.id, cOldOpen)
    assert.equal(+new Date(allList.items[allList.items.length - 1]!.staffActivityAt), +new Date(t1))

    // 2. Unassigned queue sorts historical open rows by last_message_at ASC ahead of pending, with working cursor pagination
    const page1 = await listConversations(runtime, orgId, listInput.parse({ queue: 'unassigned', status: 'all', limit: 2 }), activeStaff)
    assert.deepEqual(
      page1.items.map((i) => i.id),
      [cOldOpen, cNewOpen],
    )
    assert.ok(page1.nextCursor)
    const page2 = await listConversations(
      runtime,
      orgId,
      listInput.parse({ queue: 'unassigned', status: 'all', limit: 2, cursor: page1.nextCursor! }),
      activeStaff,
    )
    assert.deepEqual(
      page2.items.map((i) => i.id),
      [cPending],
    )

    // 3. Unassigned historical snoozed rows remain visible in All, manually resumable, AND auto-wake on inboxTick
    const snoozedList = await listConversations(runtime, orgId, listInput.parse({ queue: 'all', status: 'snoozed' }), activeStaff)
    assert.equal(snoozedList.items.length, 2)

    const resumedManual = await staffCommand(runtime, cSnoozedManual, orgId, activeStaff, { action: 'resume', requestId: uuidv7() })
    assert.equal(resumedManual.conversation.status, 'open')
    assert.equal(resumedManual.conversation.assignee, null)
    assert.ok(resumedManual.conversation.waitingSince)

    const tickRes = await inboxTick(runtime)
    assert.equal(tickRes.resumed, 1)
    const afterTick = await readInbox(runtime, orgId, cSnoozedTick, pageInput.parse({}))
    assert.equal(afterTick.conversation.status, 'open')
    assert.equal(afterTick.conversation.assignee, null)
    assert.ok(afterTick.conversation.waitingSince)
  } finally {
    await db.close()
  }
})

test('full write & lifecycle operations work end-to-end on unbackfilled pre-0023 rows across all 5 states', async () => {
  const db = new PGlite()
  try {
    await setupBaseSchema(db)
    const orgId = 'org-hist'
    const ownerId = 'hist-owner'
    const contribId = 'hist-contrib'
    const customerId = 'hist-cust'
    await db.query('INSERT INTO organization VALUES ($1, $1, $1)', [orgId])
    await db.query(
      `INSERT INTO "user" (id, name, email) VALUES
        ($1, 'Alice', 'alice@hist.com'),
        ($2, 'Charlie', 'charlie@hist.com'),
        ($3, 'Cust', 'cust@hist.com')`,
      [ownerId, contribId, customerId],
    )
    await db.query(
      `INSERT INTO member (id, organization_id, user_id, role, suspended_at) VALUES
        ('m-o', $1, $2, 'owner', NULL),
        ('m-c', $1, $3, 'contributor', NULL)`,
      [orgId, ownerId, contribId],
    )

    const tOld = new Date(Date.now() - 6 * 3600_000).toISOString()
    const dueFuture = new Date(Date.now() + 3600_000).toISOString()
    const duePast = new Date(Date.now() - 60_000).toISOString()

    // Seed pre-0023 historical rows across ALL 5 states
    const ids = {
      openReply: uuidv7(),
      openClaimSnooze: uuidv7(),
      openNotePriority: uuidv7(),
      openCustomerFollowup: uuidv7(),
      openBatch1: uuidv7(),
      openBatch2: uuidv7(),
      pendingReply: uuidv7(),
      pendingCustomer: uuidv7(),
      pendingTimeoutClose: uuidv7(),
      snoozedAssign: uuidv7(),
      snoozedCustomer: uuidv7(),
      snoozedClose: uuidv7(),
      aiTakeover: uuidv7(),
      closedReopen: uuidv7(),
    }

    const seedRow = async (id: string, status: string, due: string | null) => {
      await db.query(
        `INSERT INTO conversation (id, org_id, user_id, status, state_due_at, last_message_at, preview_text, last_seq)
         VALUES ($1, $2, $3, $4, $5, $6, 'Legacy question', 1)`,
        [id, orgId, customerId, status, due, tOld],
      )
      await db.query(
        `INSERT INTO conversation_item (id, conversation_id, seq, author_type, author_user_id, content)
         VALUES ($1, $2, 1, 'customer', $3, '{"parts":[{"type":"text","text":"Legacy question"}]}')`,
        [uuidv7(), id, customerId],
      )
      if (due) {
        await db.query(
          `INSERT INTO scheduled_task (id, schedule_at, status, kind, ref_id)
           VALUES ($1, $2, 'pending', 'inbox_due', $3)`,
          [uuidv7(), due, id],
        )
      }
    }

    await seedRow(ids.openReply, 'open', null)
    await seedRow(ids.openClaimSnooze, 'open', null)
    await seedRow(ids.openNotePriority, 'open', null)
    await seedRow(ids.openCustomerFollowup, 'open', null)
    await seedRow(ids.openBatch1, 'open', null)
    await seedRow(ids.openBatch2, 'open', null)
    await seedRow(ids.pendingReply, 'pending', dueFuture)
    await seedRow(ids.pendingCustomer, 'pending', dueFuture)
    await seedRow(ids.pendingTimeoutClose, 'pending', duePast)
    await seedRow(ids.snoozedAssign, 'snoozed', dueFuture)
    await seedRow(ids.snoozedCustomer, 'snoozed', dueFuture)
    await seedRow(ids.snoozedClose, 'snoozed', dueFuture)
    await seedRow(ids.aiTakeover, 'ai_handling', null)
    await seedRow(ids.closedReopen, 'closed', null)

    // Apply pure-DDL 0023 migration (zero backfills!)
    await applyMigration0023(db)

    const pool = createPgPoolAdapter(db)
    const runtime: InboxRuntime = { pool }
    const actor = { orgId, customerId, retentionDays: 30 } as Actor

    // 0. Summary counts include all 6 unbackfilled open rows in unassignedOpenCount
    const summaryBefore = await inboxSummary(runtime, orgId, contribId)
    assert.equal(summaryBefore.unassignedOpenCount, 6)
    assert.equal(summaryBefore.mineOpenCount, 0)

    // 1. Historical OPEN -> Reply auto-claims to contributor, flips to pending, sets staff_activity_at, clears waiting_since
    const repliedOpen = await staffCommand(runtime, ids.openReply, orgId, contribId, {
      action: 'reply',
      content: { parts: [{ type: 'text', text: 'Working on this now' }] },
      notifyByEmail: false,
      requestId: uuidv7(),
    })
    assert.equal(repliedOpen.conversation.status, 'pending')
    assert.equal(repliedOpen.conversation.assignee?.id, contribId)
    assert.equal(repliedOpen.conversation.waitingSince, null)
    const mineAfterReply = await listConversations(runtime, orgId, listInput.parse({ queue: 'mine', status: 'all' }), contribId)
    assert.ok(mineAfterReply.items.some((i) => i.id === ids.openReply))

    // 2. Historical OPEN -> Contributor claims, unassigns self, then snoozes (auto-claims)
    const claimed = await staffCommand(runtime, ids.openClaimSnooze, orgId, contribId, {
      action: 'assign',
      assigneeUserId: contribId,
      expectedAssigneeUserId: null,
      requestId: uuidv7(),
    })
    assert.equal(claimed.conversation.assignee?.id, contribId)
    const unclaimed = await staffCommand(runtime, ids.openClaimSnooze, orgId, contribId, {
      action: 'assign',
      assigneeUserId: null,
      requestId: uuidv7(),
    })
    assert.equal(unclaimed.conversation.assignee, null)
    const snoozedAuto = await staffCommand(runtime, ids.openClaimSnooze, orgId, contribId, {
      action: 'snooze',
      wakeAt: new Date(Date.now() + 7200_000).toISOString(),
      timeZone: 'UTC',
      requestId: uuidv7(),
    })
    assert.equal(snoozedAuto.conversation.status, 'snoozed')
    assert.equal(snoozedAuto.conversation.assignee?.id, contribId)

    // 3. Historical OPEN -> Set high priority (keeps staff_activity_at NULL, priority_desc sort still works!) + internal note & @mention
    const prio = await staffCommand(runtime, ids.openNotePriority, orgId, ownerId, {
      action: 'set_priority',
      priority: 'high',
      requestId: uuidv7(),
    })
    assert.equal(prio.conversation.priority, 'high')
    const prioList = await listConversations(
      runtime,
      orgId,
      listInput.parse({ queue: 'all', status: 'all', sort: 'priority_desc' }),
      ownerId,
    )
    assert.equal(prioList.items[0]!.id, ids.openNotePriority)

    await addInternalNote(
      runtime,
      ids.openNotePriority,
      orgId,
      ownerId,
      noteInput.parse({ requestId: uuidv7(), text: '@Charlie check legacy ticket', mentionUserIds: [contribId] }),
    )
    const mentions = await listMentions(runtime, orgId, contribId, mentionsInput.parse({ filter: 'unread' }))
    assert.equal(mentions.items.length, 1)
    assert.equal(mentions.items[0]!.conversation.id, ids.openNotePriority)
    // Preview text stayed 'Legacy question' (internal note isolated)
    const rawNoteRow = (await db.query('SELECT preview_text FROM conversation WHERE id = $1', [ids.openNotePriority])).rows[0] as {
      preview_text: string
    }
    assert.equal(rawNoteRow.preview_text, 'Legacy question')

    // 4. Historical OPEN -> Customer follow-up message populates waiting_since
    const openFollowup = await startRun(
      runtime,
      ids.openCustomerFollowup,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text: 'Any update?' }] } },
      }),
    )
    assert.equal(openFollowup.mode, 'human')
    assert.ok(openFollowup.conversation.waiting_since)

    // 5. Historical OPEN -> Batch assign & batch close
    const batchAssign = await batchStaffCommand(
      runtime,
      orgId,
      ownerId,
      batchActionInput.parse({
        requestId: uuidv7(),
        conversationIds: [ids.openBatch1, ids.openBatch2],
        action: 'assign',
        assigneeUserId: contribId,
      }),
    )
    assert.equal(batchAssign.updatedCount, 2)
    const batchClose = await batchStaffCommand(
      runtime,
      orgId,
      contribId,
      batchActionInput.parse({
        requestId: uuidv7(),
        conversationIds: [ids.openBatch1, ids.openBatch2],
        action: 'close',
      }),
    )
    assert.equal(batchClose.updatedCount, 2)

    // 6. Historical PENDING -> Reply auto-claims; customer message wakes to open; expired pending auto-closes via inboxTick
    const repliedPending = await staffCommand(runtime, ids.pendingReply, orgId, ownerId, {
      action: 'reply',
      content: { parts: [{ type: 'text', text: 'Following up' }] },
      notifyByEmail: false,
      requestId: uuidv7(),
    })
    assert.equal(repliedPending.conversation.status, 'pending')
    assert.equal(repliedPending.conversation.assignee?.id, ownerId)

    const wokePending = await startRun(
      runtime,
      ids.pendingCustomer,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text: 'Still broken' }] } },
      }),
    )
    assert.equal(wokePending.conversation.status, 'open')
    assert.equal(wokePending.conversation.assignee_user_id, null)
    assert.ok(wokePending.conversation.waiting_since)

    const tickClosed = await inboxTick(runtime)
    assert.equal(tickClosed.closed, 1)
    const afterTimeoutClose = await readInbox(runtime, orgId, ids.pendingTimeoutClose, pageInput.parse({}))
    assert.equal(afterTimeoutClose.conversation.status, 'closed')

    // 7. Historical SNOOZED (unassigned) -> Owner can assign directly + internal note; customer msg wakes; contributor can close
    const assignedSnoozed = await staffCommand(runtime, ids.snoozedAssign, orgId, ownerId, {
      action: 'assign',
      assigneeUserId: contribId,
      requestId: uuidv7(),
    })
    assert.equal(assignedSnoozed.conversation.status, 'snoozed')
    assert.equal(assignedSnoozed.conversation.assignee?.id, contribId)
    await addInternalNote(
      runtime,
      ids.snoozedAssign,
      orgId,
      ownerId,
      noteInput.parse({ requestId: uuidv7(), text: 'Note on legacy snoozed', mentionUserIds: [] }),
    )

    const wokeSnoozedCust = await startRun(
      runtime,
      ids.snoozedCustomer,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text: 'Urgent now' }] } },
      }),
    )
    assert.equal(wokeSnoozedCust.conversation.status, 'open')
    assert.equal(wokeSnoozedCust.conversation.assignee_user_id, null)
    assert.ok(wokeSnoozedCust.conversation.waiting_since)

    const closedSnoozed = await staffCommand(runtime, ids.snoozedClose, orgId, contribId, {
      action: 'close',
      requestId: uuidv7(),
    })
    assert.equal(closedSnoozed.conversation.status, 'closed')
    const closedSnoozedTask = (
      await db.query("SELECT status FROM scheduled_task WHERE ref_id = $1 AND kind = 'inbox_due'", [ids.snoozedClose])
    ).rows[0] as { status: string }
    assert.equal(closedSnoozedTask.status, 'cancelled')

    // 8. Historical AI_HANDLING -> Internal note stays hidden + immediate takeover assigns to actor
    await addInternalNote(
      runtime,
      ids.aiTakeover,
      orgId,
      ownerId,
      noteInput.parse({ requestId: uuidv7(), text: 'Internal AI check', mentionUserIds: [] }),
    )
    const tookOver = await staffCommand(runtime, ids.aiTakeover, orgId, contribId, {
      action: 'takeover',
      requestId: uuidv7(),
    })
    assert.equal(tookOver.conversation.status, 'open')
    assert.equal(tookOver.conversation.assignee?.id, contribId)
    assert.ok(tookOver.conversation.waitingSince)

    // 9. Historical CLOSED -> Read-only enforced; customer message reopens cleanly to ai_handling
    const closedDetail = await readInbox(runtime, orgId, ids.closedReopen, pageInput.parse({}))
    assert.equal(+new Date(closedDetail.conversation.staffActivityAt), +new Date(tOld))
    await assert.rejects(
      () =>
        staffCommand(runtime, ids.closedReopen, orgId, ownerId, {
          action: 'assign',
          assigneeUserId: ownerId,
          requestId: uuidv7(),
        }),
      errorCode('state_conflict'),
    )
    const reopenedClosed = await startRun(
      runtime,
      ids.closedReopen,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text: 'Reopening legacy chat' }] } },
      }),
    )
    assert.equal(reopenedClosed.mode, 'ai')
    assert.equal(reopenedClosed.conversation.status, 'ai_handling')
    assert.equal(reopenedClosed.conversation.assignee_user_id, null)
  } finally {
    await db.close()
  }
})

test('5-state x 3-role permissions, auto-claim, collision 409, and closed read-only enforcement', async () => {
  const env = await createEnv()
  try {
    const { runtime, orgId, ownerId, managerId, contribId, suspendedId, startCustomerConv } = env
    const { id, run } = await startCustomerConv('Duplicate invoice charge')

    // 1. ai_handling: cannot assign directly, but anyone can write internal note
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, ownerId, {
          action: 'assign',
          assigneeUserId: ownerId,
          requestId: uuidv7(),
        }),
      errorCode('state_conflict'),
    )
    const aiNote = await addInternalNote(
      runtime,
      id,
      orgId,
      contribId,
      noteInput.parse({ requestId: uuidv7(), text: '@CC checking Stripe', mentionUserIds: [ownerId, suspendedId, contribId] }),
    )
    assert.equal(aiNote.item.authorType, 'internal_note')
    assert.equal(aiNote.conversation.status, 'ai_handling')

    // Customer retry while AI failed STILL succeeds despite internal_note being the highest seq
    await env.db.query("UPDATE agent_run SET status='failed', error='timeout', finished_at=now() WHERE id=$1", [run.run!.id])
    const retried = await startRun(
      runtime,
      id,
      env.actor,
      chatInput.parse({ action: 'retry', idempotency_key: uuidv7(), trigger_item_id: run.item.id }),
    )
    assert.equal(retried.mode, 'ai')

    // 2. AI handoff -> open & unassigned
    await handoff(runtime, id, orgId, retried.run!.id, 'user_requested')
    const afterHandoff = await readInbox(runtime, orgId, id, pageInput.parse({}))
    assert.equal(afterHandoff.conversation.status, 'open')
    assert.equal(afterHandoff.conversation.assignee, null)
    assert.ok(afterHandoff.conversation.waitingSince)

    // 3. Contributor cannot assign unassigned conversation to someone else
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, contribId, {
          action: 'assign',
          assigneeUserId: managerId,
          requestId: uuidv7(),
        }),
      errorCode('forbidden'),
    )

    // 4. First-come-first-served unassigned reply auto-claims for Leo; Mia racing next gets 409 assignee_conflict
    const firstReply = await staffCommand(runtime, id, orgId, contribId, {
      action: 'reply',
      requestId: uuidv7(),
      content: { parts: [{ type: 'text', text: 'Checking your billing now!' }] },
    })
    assert.equal(firstReply.conversation.status, 'pending')
    assert.equal(firstReply.conversation.assignee?.id, contribId)
    assert.equal(firstReply.conversation.waitingSince, null)

    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, managerId, {
          action: 'reply',
          requestId: uuidv7(),
          content: { parts: [{ type: 'text', text: 'Duplicate reply from Mia' }] },
        }),
      (err: unknown) => {
        const data = (err as { data?: { code?: string; assignee?: { id?: string; name?: string } } }).data
        return data?.code === 'assignee_conflict' && data.assignee?.id === contribId && data.assignee?.name === 'Leo'
      },
    )

    // 5. Colleague writing internal note does NOT break Leo's reply even if Leo passes pre-note expectedLastSeq
    const seqBeforeNote = firstReply.conversation.lastSeq
    await addInternalNote(
      runtime,
      id,
      orgId,
      managerId,
      noteInput.parse({ requestId: uuidv7(), text: '@Leo refund approved', mentionUserIds: [contribId] }),
    )
    const secondReply = await staffCommand(runtime, id, orgId, contribId, {
      action: 'reply',
      requestId: uuidv7(),
      expectedLastSeq: seqBeforeNote,
      content: { parts: [{ type: 'text', text: 'Refund has been issued!' }] },
    })
    assert.equal(secondReply.conversation.status, 'pending')

    // 6. Owner/Manager explicit takeover_assignee transfers ownership before replying
    const taken = await staffCommand(runtime, id, orgId, managerId, {
      action: 'takeover_assignee',
      requestId: uuidv7(),
    })
    assert.equal(taken.conversation.assignee?.id, managerId)

    // Contributor racing to claim for themselves when Mia already holds it gets 409 assignee_conflict (NOT 403 forbidden)
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, contribId, {
          action: 'assign',
          assigneeUserId: contribId,
          requestId: uuidv7(),
        }),
      (err: unknown) => {
        const data = (err as { data?: { code?: string; assignee?: { id?: string; name?: string } } }).data
        return data?.code === 'assignee_conflict' && data.assignee?.id === managerId && data.assignee?.name === 'Mia'
      },
    )

    // Concurrent AI takeover race also returns 409 assignee_conflict (not revision_conflict)
    const aiRace = await startCustomerConv('Concurrent AI takeover')
    await env.db.query("UPDATE agent_run SET status='completed', finished_at=now() WHERE id=$1", [aiRace.run.run!.id])
    const aiPreSeq = (await readInbox(runtime, orgId, aiRace.id, pageInput.parse({}))).conversation.lastSeq
    await staffCommand(runtime, aiRace.id, orgId, managerId, {
      action: 'takeover',
      expectedLastSeq: aiPreSeq,
      requestId: uuidv7(),
    })
    await assert.rejects(
      () =>
        staffCommand(runtime, aiRace.id, orgId, contribId, {
          action: 'takeover',
          expectedLastSeq: aiPreSeq,
          requestId: uuidv7(),
        }),
      (err: unknown) => {
        const data = (err as { data?: { code?: string; assignee?: { id?: string; name?: string } } }).data
        return data?.code === 'assignee_conflict' && data.assignee?.id === managerId && data.assignee?.name === 'Mia'
      },
    )
    assert.equal(taken.conversation.assignee?.id, managerId)

    // Contributor cannot manage Mia's conversation (snooze/close/priority/unassign/takeover_assignee)
    for (const badCmd of [
      { action: 'takeover_assignee' as const, requestId: uuidv7() },
      { action: 'assign' as const, assigneeUserId: null, requestId: uuidv7() },
      { action: 'close' as const, requestId: uuidv7() },
      { action: 'set_priority' as const, priority: 'normal' as const, requestId: uuidv7() },
      { action: 'snooze' as const, wakeAt: new Date(Date.now() + 3600_000).toISOString(), timeZone: 'UTC', requestId: uuidv7() },
    ]) {
      await assert.rejects(() => staffCommand(runtime, id, orgId, contribId, badCmd), errorCode('forbidden'))
    }

    // 7. Snooze: Mia snoozes, Owner reassigns snoozed to Leo (keeps timer!), cannot unassign snoozed
    const wakeAt = new Date(Date.now() + 7200_000).toISOString()
    const snoozed = await staffCommand(runtime, id, orgId, managerId, {
      action: 'snooze',
      wakeAt,
      timeZone: 'UTC',
      requestId: uuidv7(),
    })
    assert.equal(snoozed.conversation.status, 'snoozed')
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, ownerId, {
          action: 'assign',
          assigneeUserId: null,
          requestId: uuidv7(),
        }),
      errorCode('state_conflict'),
    )
    const reassignedSnooze = await staffCommand(runtime, id, orgId, ownerId, {
      action: 'assign',
      assigneeUserId: contribId,
      requestId: uuidv7(),
    })
    assert.equal(reassignedSnooze.conversation.status, 'snoozed')
    assert.equal(reassignedSnooze.conversation.assignee?.id, contribId)
    assert.equal(+new Date(reassignedSnooze.conversation.stateDueAt!), +new Date(wakeAt))

    // Contributor cannot reassign snoozed, but CAN resume own snoozed and then unassign self
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, contribId, {
          action: 'assign',
          assigneeUserId: null,
          requestId: uuidv7(),
        }),
      errorCode('forbidden'),
    )
    const resumed = await staffCommand(runtime, id, orgId, contribId, { action: 'resume', requestId: uuidv7() })
    assert.equal(resumed.conversation.status, 'open')
    const unassigned = await staffCommand(runtime, id, orgId, contribId, {
      action: 'assign',
      assigneeUserId: null,
      requestId: uuidv7(),
    })
    assert.equal(unassigned.conversation.assignee, null)

    // 8. Close -> completely read-only (blocks reply, note, assign, snooze, priority)
    const closed = await staffCommand(runtime, id, orgId, ownerId, { action: 'close', requestId: uuidv7() })
    assert.equal(closed.conversation.status, 'closed')
    await assert.rejects(
      () =>
        addInternalNote(
          runtime,
          id,
          orgId,
          ownerId,
          noteInput.parse({ requestId: uuidv7(), text: 'Late note', mentionUserIds: [] }),
        ),
      errorCode('state_conflict'),
    )
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, ownerId, {
          action: 'set_priority',
          priority: 'normal',
          requestId: uuidv7(),
        }),
      errorCode('state_conflict'),
    )
    await assert.rejects(
      () =>
        staffCommand(runtime, id, orgId, ownerId, {
          action: 'assign',
          assigneeUserId: ownerId,
          requestId: uuidv7(),
        }),
      errorCode('state_conflict'),
    )
  } finally {
    await env.db.close()
  }
})

test('deferred AI takeover assigns to requester, internal notes stay invisible to Widget and AI after reopen', async () => {
  const env = await createEnv()
  try {
    const { runtime, orgId, ownerId, managerId, actor, startCustomerConv } = env
    const { id, run } = await startCustomerConv('How do I configure SAML?')
    const secretMarker = 'INTERNAL_SECRET_DO_NOT_LEAK_42'

    // Write internal note while AI is running
    await addInternalNote(
      runtime,
      id,
      orgId,
      managerId,
      noteInput.parse({ requestId: uuidv7(), text: `@CC ${secretMarker}`, mentionUserIds: [ownerId] }),
    )

    // Verify conversation preview_text did NOT absorb the internal note
    const convRow = (await env.db.query('SELECT preview_text FROM conversation WHERE id = $1', [id])).rows[0] as { preview_text: string }
    assert.ok(!convRow.preview_text.includes(secretMarker))

    // Verify publicItem hides internal_note completely (Widget isolation)
    const rawItems = (await env.db.query('SELECT * FROM conversation_item WHERE conversation_id = $1 ORDER BY seq', [id])).rows
    const widgetItems = rawItems.map(publicItem).filter(Boolean)
    assert.ok(!JSON.stringify(widgetItems).includes(secretMarker))

    // Deferred takeover by CC while AI is running -> completing run assigns to CC
    await staffCommand(runtime, id, orgId, ownerId, { action: 'takeover', requestId: uuidv7() })
    const completed = await completeRun(runtime, id, actor, run.run!.id, uuidv7(), {
      parts: [{ type: 'text', text: 'Here is how SAML works.' }],
    })
    assert.ok(completed.takeover)
    const afterTakeover = await readInbox(runtime, orgId, id, pageInput.parse({}))
    assert.equal(afterTakeover.conversation.status, 'open')
    assert.equal(afterTakeover.conversation.assignee?.id, ownerId)

    // Close and reopen via new customer message -> assignee clears to NULL and AI context excludes internal_note
    await staffCommand(runtime, id, orgId, ownerId, { action: 'close', requestId: uuidv7() })
    const reopened = await startRun(
      runtime,
      id,
      actor,
      chatInput.parse({
        action: 'send',
        idempotency_key: uuidv7(),
        message: { id: uuidv7(), content: { parts: [{ type: 'text', text: 'Another question' }] } },
      }),
    )
    assert.equal(reopened.mode, 'ai')
    assert.equal(reopened.conversation.assignee_user_id, null)

    const aiCtx = await readConversationContext(env.pool, actor, id, Number(reopened.item.seq))
    assert.ok(!JSON.stringify(aiCtx).includes(secretMarker))
  } finally {
    await env.db.close()
  }
})

test('queues, mentions read state, summary badge, batch actions, tick wakeup, and member release', async () => {
  const env = await createEnv()
  try {
    const { runtime, orgId, ownerId, managerId, contribId, suspendedId, startCustomerConv } = env
    const c1 = await startCustomerConv('First unassigned')
    const c2 = await startCustomerConv('Second unassigned')
    const c3 = await startCustomerConv('Third assigned to Mia')
    await handoff(runtime, c1.id, orgId, c1.run.run!.id, 'knowledge_gap')
    await handoff(runtime, c2.id, orgId, c2.run.run!.id, 'knowledge_gap')
    await handoff(runtime, c3.id, orgId, c3.run.run!.id, 'knowledge_gap')

    // Assign c3 to Mia
    await staffCommand(runtime, c3.id, orgId, ownerId, { action: 'assign', assigneeUserId: managerId, requestId: uuidv7() })
    // Mia mentions CC on c3
    await addInternalNote(
      runtime,
      c3.id,
      orgId,
      managerId,
      noteInput.parse({ requestId: uuidv7(), text: '@CC please review this', mentionUserIds: [ownerId] }),
    )

    // listInboxMembers excludes suspended member
    const members = await listInboxMembers(runtime, orgId)
    assert.deepEqual(
      members.items.map((m) => m.id),
      [ownerId, managerId, contribId],
    )
    assert.ok(!members.items.some((m) => m.id === suspendedId))

    // Summary for CC: 0 mine, 2 unassigned, 1 unread mention; openConversations excludes Mia's c3
    const sumBefore = await inboxSummary(runtime, orgId, ownerId)
    assert.equal(sumBefore.mineOpenCount, 0)
    assert.equal(sumBefore.unassignedOpenCount, 2)
    assert.equal(sumBefore.unreadMentionCount, 1)
    assert.deepEqual(sumBefore.unreadMentionConversationIds, [c3.id])
    assert.ok(!sumBefore.openConversations.some((c) => c.id === c3.id))

    // Unassigned queue returns c1, c2 ordered by waiting_since ASC
    const unassignedList = await listConversations(runtime, orgId, listInput.parse({ queue: 'unassigned', status: 'open' }), ownerId)
    assert.deepEqual(
      unassignedList.items.map((i) => i.id),
      [c1.id, c2.id],
    )

    // Mentions list has 1 unread item; opening detail as CC marks it read
    const mentionsBefore = await listMentions(runtime, orgId, ownerId, mentionsInput.parse({ filter: 'unread' }))
    assert.equal(mentionsBefore.items.length, 1)
    assert.equal(mentionsBefore.items[0]!.conversation.id, c3.id)

    await readInbox(runtime, orgId, c3.id, pageInput.parse({}), ownerId)
    const mentionsAfter = await listMentions(runtime, orgId, ownerId, mentionsInput.parse({ filter: 'unread' }))
    assert.equal(mentionsAfter.items.length, 0)

    // Batch assign c1 + c2 to Leo (c3 already assigned to Mia; let's close c2 first to test skipping closed!)
    await staffCommand(runtime, c2.id, orgId, ownerId, { action: 'close', requestId: uuidv7() })
    const batch = await batchStaffCommand(
      runtime,
      orgId,
      ownerId,
      batchActionInput.parse({
        requestId: uuidv7(),
        conversationIds: [c1.id, c2.id],
        action: 'assign',
        assigneeUserId: contribId,
      }),
    )
    assert.equal(batch.updatedCount, 1)
    assert.deepEqual(batch.updatedIds, [c1.id])
    assert.equal(batch.skippedCount, 1)
    assert.deepEqual(batch.skippedIds, [c2.id])

    // Snooze c1 as Leo, then release Leo's assignments due to suspension -> c1 wakes to open/unassigned with member_suspended reason!
    await staffCommand(runtime, c1.id, orgId, contribId, {
      action: 'snooze',
      wakeAt: new Date(Date.now() + 3600_000).toISOString(),
      timeZone: 'UTC',
      requestId: uuidv7(),
    })
    const released = await releaseMemberInboxAssignments(env.pool, orgId, contribId, 'member_suspended')
    assert.equal(released, 1)
    const c1AfterRelease = await readInbox(runtime, orgId, c1.id, pageInput.parse({}))
    assert.equal(c1AfterRelease.conversation.status, 'open')
    assert.equal(c1AfterRelease.conversation.assignee, null)
    const c1Events = c1AfterRelease.items.flatMap((i) => i.content.parts).filter((p) => p.type === 'system_event')
    assert.ok(c1Events.some((p) => p.kind === 'unassigned' && p.reason === 'member_suspended'))

    // Assign c1 back to Mia, suspend Mia directly (simulating out-of-band seat expiry), then verify inboxTick sweeps both
    // the snoozed c3 (due wake) and the open c1 (inactive assignee sweep) with reason = member_suspended.
    await staffCommand(runtime, c1.id, orgId, ownerId, { action: 'assign', assigneeUserId: managerId, requestId: uuidv7() })
    await staffCommand(runtime, c3.id, orgId, managerId, {
      action: 'snooze',
      wakeAt: new Date(Date.now() + 3600_000).toISOString(),
      timeZone: 'UTC',
      requestId: uuidv7(),
    })
    await env.db.query("UPDATE member SET suspended_at = now() WHERE organization_id = $1 AND user_id = $2", [orgId, managerId])
    await env.db.query("UPDATE conversation SET state_due_at = now() - interval '1 minute' WHERE id = $1", [c3.id])
    await env.db.query("UPDATE scheduled_task SET schedule_at = now() - interval '1 minute' WHERE ref_id = $1 AND kind = 'inbox_due'", [c3.id])
    const tickRes = await inboxTick(runtime)
    assert.equal(tickRes.resumed, 1)
    const c3AfterWake = await readInbox(runtime, orgId, c3.id, pageInput.parse({}))
    assert.equal(c3AfterWake.conversation.status, 'open')
    assert.equal(c3AfterWake.conversation.assignee, null)
    const c1AfterSweep = await readInbox(runtime, orgId, c1.id, pageInput.parse({}))
    assert.equal(c1AfterSweep.conversation.status, 'open')
    assert.equal(c1AfterSweep.conversation.assignee, null)
    const c1SweepEvents = c1AfterSweep.items.flatMap((i) => i.content.parts).filter((p) => p.type === 'system_event')
    assert.equal(c1SweepEvents.filter((p) => p.kind === 'unassigned' && p.reason === 'member_suspended').length, 2)
  } finally {
    await env.db.close()
  }
})
