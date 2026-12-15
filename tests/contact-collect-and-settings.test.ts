import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Pool } from 'pg'
import { uuidv7 } from 'uuidv7'
import { loadAgentPromptContext } from '../server/lib/agent/prompts/context'
import { appendItem, type Actor } from '../server/lib/agent/runtime'
import { handoffLocked, lockInbox, staffCommand } from '../server/lib/inbox/service'
import { listConversations, readInbox } from '../server/lib/inbox/queries'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
assert.ok(['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL!).hostname), 'Integration tests require a local database')
after(() => pool.end())

test('organization_setting flows enabled custom instructions and agent names into loadAgentPromptContext', async () => {
  const orgId = `agent-settings-test-${uuidv7()}`
  const actor = { orgId, customerId: 'settings-customer', session: { user: { isAnonymous: true } } } as unknown as Actor
  await pool.query('INSERT INTO organization (id,name,slug,metadata) VALUES ($1,$2,$1,$3)', [orgId, 'Acme Corp', '{}'])
  try {
    await pool.query(
      `INSERT INTO organization_setting (org_id, key, value) VALUES
        ($1, 'agent.name', $2::jsonb),
        ($1, 'agent.custom_instructions', $3::jsonb)`,
      [
        orgId,
        JSON.stringify({ en: 'Aria', zh: '艾莉亚' }),
        JSON.stringify([
          { id: 'ins_1', content: 'Route refunds to billing@acme.example', enabled: true },
          { id: 'ins_2', content: 'Disabled instruction should not load', enabled: false },
        ]),
      ],
    )
    const context = await loadAgentPromptContext(pool, actor)
    assert.deepEqual(context.agentNames, { en: 'Aria', zh: '艾莉亚' })
    assert.deepEqual(context.customInstructions, ['Route refunds to billing@acme.example'])
  }
  finally {
    await pool.query('DELETE FROM organization WHERE id=$1', [orgId])
  }
})

test('anonymous handoff appends contact_collect, supports metadata email search and future reply email scheduling', async () => {
  const orgId = `contact-collect-test-${uuidv7()}`
  const staffUserId = `staff-${uuidv7()}`
  const guestUserId = `guest-${uuidv7()}`
  const signedInUserId = `signed-${uuidv7()}`
  const convGuestVisible = uuidv7()
  const convGuestSilent = uuidv7()
  const convGuestTakeover = uuidv7()
  const convSignedIn = uuidv7()

  const staffEmail = `${staffUserId}@acme.invalid`
  const guestAuthEmail = `${guestUserId}@guest.invalid`
  const signedEmail = `${signedInUserId}@acme.invalid`

  await pool.query('INSERT INTO organization (id,name,slug,metadata) VALUES ($1,$2,$1,$3)', [orgId, 'Acme Corp', '{}'])
  await pool.query(
    `INSERT INTO "user" (id,name,email,email_verified,is_anonymous,created_at,updated_at) VALUES
      ($1,'Staff',$4,true,false,now(),now()),
      ($2,'Guest',$5,false,true,now(),now()),
      ($3,'Signed',$6,true,false,now(),now())`,
    [staffUserId, guestUserId, signedInUserId, staffEmail, guestAuthEmail, signedEmail],
  )
  await pool.query(
    'INSERT INTO member (id,organization_id,user_id,role,created_at) VALUES ($1,$2,$3,$4,now())',
    [uuidv7(), orgId, staffUserId, 'owner'],
  )

  const seedConv = async (convId: string, userId: string, withRunningRun = true) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('INSERT INTO conversation (id,org_id,user_id) VALUES ($1,$2,$3)', [convId, orgId, userId])
      const trigger = await appendItem(client, {
        id: uuidv7(),
        conversationId: convId,
        author: 'customer',
        userId,
        content: { parts: [{ type: 'text', text: 'Need human help' }] },
      })
      const runId = uuidv7()
      if (withRunningRun) {
        await client.query(
          "INSERT INTO agent_run (id,conversation_id,trigger_item_id,idempotency_key,deadline_at) VALUES ($1,$2,$3,$4,now()+interval '2 minutes')",
          [runId, convId, trigger.id, uuidv7()],
        )
      }
      await client.query('COMMIT')
      return runId
    }
    catch (err) {
      await client.query('ROLLBACK')
      throw err
    }
    finally {
      client.release()
    }
  }

  try {
    // 1. Anonymous guest + customer-visible AI handoff -> MUST append contact_collect
    const runVisible = await seedConv(convGuestVisible, guestUserId, true)
    const client1 = await pool.connect()
    try {
      await client1.query('BEGIN')
      const row = await lockInbox(client1, convGuestVisible, orgId)
      await handoffLocked(client1, row, runVisible, 'user_requested')
      await client1.query('COMMIT')
    }
    finally {
      client1.release()
    }

    const detailBefore = await readInbox({ pool }, orgId, convGuestVisible, { limit: 50 })
    assert.equal(detailBefore.customer?.contactEmail, null)
    assert.equal(detailBefore.items.some(i => i.content.parts.some(p => p.type === 'contact_collect')), true)

    // Staff reply BEFORE guest leaves email -> NO inbox_email scheduled
    const firstReply = await staffCommand({ pool }, convGuestVisible, orgId, staffUserId, {
      action: 'reply',
      requestId: uuidv7(),
      expectedLastSeq: detailBefore.conversation.lastSeq,
      content: { parts: [{ type: 'text', text: 'First reply before email' }] },
    })
    const { rowCount: tasksBefore } = await pool.query("SELECT 1 FROM scheduled_task WHERE kind='inbox_email' AND item_id=$1", [firstReply.item.id])
    assert.equal(tasksBefore, 0)

    // Simulate guest submitting contact email
    const guestEmail = `guest-${orgId.slice(-6)}@example.com`
    await pool.query(
      `UPDATE conversation SET metadata = jsonb_set(metadata, '{contact}', $2::jsonb, true) WHERE id=$1`,
      [convGuestVisible, JSON.stringify({ email: guestEmail, updatedAt: new Date().toISOString() })],
    )

    // Inbox detail exposes customer.contactEmail; list search matches guest contact email
    const detailAfter = await readInbox({ pool }, orgId, convGuestVisible, { limit: 50 })
    assert.equal(detailAfter.customer?.email, null)
    assert.equal(detailAfter.customer?.contactEmail, guestEmail)
    const searchRes = await listConversations({ pool }, orgId, { queue: 'all', status: 'all', assignee: 'anyone', priority: 'all', q: guestEmail, sort: 'activity_desc', limit: 20 })
    assert.equal(searchRes.items.some(item => item.id === convGuestVisible), true)

    // Staff reply AFTER guest leaves email -> schedules inbox_email (no retroactive task for firstReply)
    const secondReply = await staffCommand({ pool }, convGuestVisible, orgId, staffUserId, {
      action: 'reply',
      requestId: uuidv7(),
      expectedLastSeq: detailAfter.conversation.lastSeq,
      content: { parts: [{ type: 'text', text: 'Second reply after email' }] },
    })
    const { rowCount: tasksAfter } = await pool.query("SELECT 1 FROM scheduled_task WHERE kind='inbox_email' AND item_id=$1", [secondReply.item.id])
    assert.equal(tasksAfter, 1)
    const { rowCount: tasksFirstStillZero } = await pool.query("SELECT 1 FROM scheduled_task WHERE kind='inbox_email' AND item_id=$1", [firstReply.item.id])
    assert.equal(tasksFirstStillZero, 0)

    // 2. Anonymous guest + silent ai_error handoff -> NO contact_collect
    const runSilent = await seedConv(convGuestSilent, guestUserId, true)
    const client2 = await pool.connect()
    try {
      await client2.query('BEGIN')
      const row = await lockInbox(client2, convGuestSilent, orgId)
      await handoffLocked(client2, row, runSilent, 'ai_error', true)
      await client2.query('COMMIT')
    }
    finally {
      client2.release()
    }
    const silentDetail = await readInbox({ pool }, orgId, convGuestSilent, { limit: 50 })
    assert.equal(silentDetail.items.some(i => i.content.parts.some(p => p.type === 'contact_collect')), false)

    // 3. Anonymous guest + manual staff takeover -> NO contact_collect
    await seedConv(convGuestTakeover, guestUserId, false)
    const takeoverBefore = await readInbox({ pool }, orgId, convGuestTakeover, { limit: 50 })
    await staffCommand({ pool }, convGuestTakeover, orgId, staffUserId, {
      action: 'takeover',
      requestId: uuidv7(),
      expectedLastSeq: takeoverBefore.conversation.lastSeq,
    })
    const takeoverAfter = await readInbox({ pool }, orgId, convGuestTakeover, { limit: 50 })
    assert.equal(takeoverAfter.items.some(i => i.content.parts.some(p => p.type === 'contact_collect')), false)

    // 4. Signed-in user + customer-visible AI handoff -> NO contact_collect
    const runSigned = await seedConv(convSignedIn, signedInUserId, true)
    const client4 = await pool.connect()
    try {
      await client4.query('BEGIN')
      const row = await lockInbox(client4, convSignedIn, orgId)
      await handoffLocked(client4, row, runSigned, 'user_requested')
      await client4.query('COMMIT')
    }
    finally {
      client4.release()
    }
    const signedDetail = await readInbox({ pool }, orgId, convSignedIn, { limit: 50 })
    assert.equal(signedDetail.items.some(i => i.content.parts.some(p => p.type === 'contact_collect')), false)
    assert.equal(signedDetail.customer?.contactEmail, null)
    assert.equal(signedDetail.customer?.email, signedEmail)
  }
  finally {
    const convIds = [convGuestVisible, convGuestSilent, convGuestTakeover, convSignedIn]
    await pool.query('DELETE FROM scheduled_task WHERE ref_id = ANY($1::uuid[])', [convIds])
    await pool.query('UPDATE conversation_item SET agent_run_id = NULL WHERE conversation_id = ANY($1::uuid[])', [convIds])
    await pool.query('DELETE FROM agent_run WHERE conversation_id = ANY($1::uuid[])', [convIds])
    await pool.query('DELETE FROM conversation_item WHERE conversation_id = ANY($1::uuid[])', [convIds])
    await pool.query('DELETE FROM conversation WHERE org_id=$1', [orgId])
    await pool.query('DELETE FROM member WHERE organization_id=$1', [orgId])
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [[staffUserId, guestUserId, signedInUserId]])
    await pool.query('DELETE FROM organization WHERE id=$1', [orgId])
  }
})
