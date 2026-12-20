import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THREAD = '33333333-3333-4333-8333-333333333333';
const OTHER_THREAD = '44444444-4444-4444-8444-444444444444';

describe.skipIf(!hasTestDatabase())(
  'sender screening and private inbox pings on PostgreSQL',
  () => {
    let db;
    let sql;
    beforeAll(async () => {
      db = await createMigratedDatabase('sender screening');
      sql = postgres(db.url, { max: 2, onnotice: () => {} });
    });
    beforeEach(async () => {
      await sql.unsafe(`TRUNCATE public.users, realtime.pings, realtime.messages CASCADE`);
      await insertUser(sql, { id: OWNER, auth0_sub: 'auth0|owner' });
      await insertUser(sql, { id: OTHER, auth0_sub: 'auth0|other' });
      await insertThread(sql, { id: THREAD, user_id: OWNER });
      await insertThread(sql, { id: OTHER_THREAD, user_id: OTHER });
      await sql`INSERT INTO ntfy_subscriptions(user_id, topic, enabled)
      VALUES (${OWNER}, 'owner-topic', true), (${OTHER}, 'other-topic', true)`;
      await sql`TRUNCATE realtime.pings`;
    });
    afterAll(async () => {
      await sql?.end();
      await db?.drop();
    });

    async function arrive({
      user = OWNER,
      address = 'sender@example.com',
      messageId = crypto.randomUUID(),
      archived = false,
    } = {}) {
      const [message] =
        await sql`INSERT INTO messages(user_id, thread_id, from_address, message_id, is_archived, sent_at)
      VALUES (${user}, ${user === OWNER ? THREAD : OTHER_THREAD}, ${address}, ${messageId}, ${archived}, now())
      ON CONFLICT(user_id, message_id) WHERE message_id IS NOT NULL DO NOTHING RETURNING *`;
      return message;
    }
    async function enable(user = OWNER) {
      await sql`UPDATE users SET prefs = jsonb_build_object('senderScreening', true) WHERE id = ${user}`;
    }
    async function decide(address, decision, user = OWNER) {
      await sql`INSERT INTO sender_decisions(user_id, address, decision) VALUES (${user}, ${address}, ${decision})`;
    }
    async function alerts() {
      return sql`SELECT (SELECT count(*)::int FROM browser_notification_events) AS browser,
      (SELECT count(*)::int FROM ntfy_notification_events) AS ntfy`;
    }

    it('installs private-channel authorization without altering the managed table', async () => {
      await expect(
        sql`ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY`,
      ).rejects.toMatchObject({ code: '42501' });
      const [table] =
        await sql`SELECT relrowsecurity FROM pg_class WHERE oid = 'realtime.messages'::regclass`;
      expect(table.relrowsecurity).toBe(true);
      await sql`INSERT INTO realtime.messages(extension) VALUES ('broadcast'), ('presence')`;
      const receive = (subject, topic) =>
        sql.begin(async (tx) => {
          await tx`SET LOCAL ROLE authenticated`;
          await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: subject })}, true)`;
          await tx`SELECT set_config('realtime.topic', ${topic}, true)`;
          return tx`SELECT extension FROM realtime.messages`;
        });
      expect(await receive('auth0|owner', `inbox:${OWNER}`)).toEqual([{ extension: 'broadcast' }]);
      expect(await receive('auth0|owner', `inbox:${OTHER}`)).toEqual([]);
      expect(await receive('auth0|other', `inbox:${OWNER}`)).toEqual([]);
      expect(await receive('auth0|unknown', `inbox:${OWNER}`)).toEqual([]);
      await expect(
        sql.begin(async (tx) => {
          await tx`SET LOCAL ROLE authenticated`;
          await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: 'auth0|owner' })}, true)`;
          await tx`SELECT set_config('realtime.topic', ${`inbox:${OWNER}`}, true)`;
          await tx`INSERT INTO realtime.messages(extension) VALUES ('broadcast')`;
        }),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('refuses to install a private-channel policy when managed RLS is disabled', async () => {
      const migration = await readFile(
        new URL('../0105_private_inbox_broadcasts.sql', import.meta.url),
        'utf8',
      );
      await expect(
        sql.begin(async (tx) => {
          await tx`DROP EVENT TRIGGER reject_managed_realtime_alter`;
          await tx`ALTER TABLE realtime.messages DISABLE ROW LEVEL SECURITY`;
          await tx.unsafe(migration.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, ''));
        }),
      ).rejects.toThrow(
        'realtime.messages must already have row level security enabled by Supabase',
      );
    });

    it('defaults off, persists allowed mail, queues alerts once, and deduplicates an MTA retry', async () => {
      expect((await arrive({ messageId: 'retry-id' })).screening_status).toBe('allowed');
      expect(await arrive({ messageId: 'retry-id' })).toBeUndefined();
      expect(await alerts()).toEqual([{ browser: 1, ntfy: 1 }]);
      expect(await sql`SELECT count(*)::int AS count FROM messages`).toEqual([{ count: 1 }]);
    });
    it('withholds unknown and blocked arrivals before notification exposure without hiding refresh pings', async () => {
      await enable();
      await decide('blocked@example.com', 'blocked');
      const unknown = await arrive({ archived: true });
      const blocked = await arrive({ address: '  BLOCKED@EXAMPLE.COM  ' });
      expect(unknown).toMatchObject({
        screening_status: 'held',
        auto_reply_suppressed: true,
        is_archived: true,
        is_unread: true,
      });
      expect(blocked).toMatchObject({ screening_status: 'blocked', auto_reply_suppressed: true });
      expect(await alerts()).toEqual([{ browser: 0, ntfy: 0 }]);
      const pings = await sql`SELECT payload FROM realtime.pings`;
      expect(pings).toHaveLength(2);
      expect(pings.every((row) => !row.payload.event_id)).toBe(true);
    });
    it('recognizes only exact accepted addresses and keeps independent spam/archive state', async () => {
      await enable();
      await decide('sender@example.com', 'accepted');
      const accepted = await arrive({ address: ' Sender@Example.COM ', archived: true });
      await sql`INSERT INTO message_ai(message_id, spam_verdict) VALUES (${accepted.id}, 'spam')`;
      expect(accepted.screening_status).toBe('allowed');
      expect((await arrive({ address: 'sender+tag@example.com' })).screening_status).toBe('held');
      expect((await arrive({ address: 'other@example.com' })).screening_status).toBe('held');
      const [saved] = await sql`SELECT m.is_archived, m.is_unread, ai.spam_verdict FROM messages m
      JOIN message_ai ai ON ai.message_id = m.id WHERE m.id = ${accepted.id}`;
      expect(saved).toEqual({ is_archived: true, is_unread: true, spam_verdict: 'spam' });
    });
    it('keeps owner decisions separate and retains previous held mail after disabling screening', async () => {
      await decide('sender@example.com', 'blocked');
      expect((await arrive()).screening_status).toBe('blocked');
      expect((await arrive({ user: OTHER })).screening_status).toBe('allowed');
      await enable(OTHER);
      const held = await arrive({ user: OTHER, address: 'new@example.com' });
      await sql`UPDATE users SET prefs = '{}' WHERE id = ${OTHER}`;
      expect((await arrive({ user: OTHER, address: 'next@example.com' })).screening_status).toBe(
        'allowed',
      );
      expect(
        (await sql`SELECT screening_status FROM messages WHERE id = ${held.id}`)[0]
          .screening_status,
      ).toBe('held');
    });
    it('restores held mail without replaying alerts, clearing suppression, or overwriting underlying flags', async () => {
      await enable();
      const held = await arrive({ archived: true });
      await sql`INSERT INTO message_ai(message_id, spam_verdict) VALUES (${held.id}, 'spam')`;
      await sql`UPDATE messages SET screening_status = 'allowed', search_indexed_at = NULL
      WHERE id = ${held.id} AND user_id = ${OWNER}`;
      const [restored] = await sql`SELECT m.screening_status, m.is_archived, m.is_unread,
      m.auto_reply_suppressed, ai.spam_verdict FROM messages m JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.id = ${held.id}`;
      expect(restored).toEqual({
        screening_status: 'allowed',
        is_archived: true,
        is_unread: true,
        auto_reply_suppressed: true,
        spam_verdict: 'spam',
      });
      expect(await alerts()).toEqual([{ browser: 0, ntfy: 0 }]);
      expect((await arrive()).screening_status).toBe('held');
      expect(await sql`SELECT count(*)::int AS count FROM realtime.pings`).toEqual([{ count: 3 }]);
    });
    it('applies a domain decision to the domain and its subdomains, not lookalikes', async () => {
      await enable();
      await decide('@smarty.co.uk', 'accepted');
      await decide('@spam.example', 'blocked');
      expect((await arrive({ address: 'offers@smarty.co.uk' })).screening_status).toBe('allowed');
      expect((await arrive({ address: 'News@Email.Smarty.co.uk' })).screening_status).toBe(
        'allowed',
      );
      expect((await arrive({ address: 'x@notsmarty.co.uk' })).screening_status).toBe('held');
      expect((await arrive({ address: 'x@smarty.co.uk.evil.example' })).screening_status).toBe(
        'held',
      );
      expect(await arrive({ address: 'a@deep.spam.example' })).toMatchObject({
        screening_status: 'blocked',
        auto_reply_suppressed: true,
      });
      expect(await alerts()).toEqual([{ browser: 2, ntfy: 2 }]);
    });
    it('lets an exact address override its domain, and a subdomain override its parent', async () => {
      await enable();
      await decide('@badco.example', 'blocked');
      await decide('vip@badco.example', 'accepted');
      await decide('@help.badco.example', 'accepted');
      expect((await arrive({ address: 'vip@badco.example' })).screening_status).toBe('allowed');
      expect((await arrive({ address: 'spam@badco.example' })).screening_status).toBe('blocked');
      expect((await arrive({ address: 'desk@help.badco.example' })).screening_status).toBe(
        'allowed',
      );
      const [resolved] = await sql`SELECT address, decision
      FROM public.effective_sender_decision(${OWNER}, ${' Desk@HELP.badco.example '})`;
      expect(resolved).toEqual({ address: '@help.badco.example', decision: 'accepted' });
      expect(
        await sql`SELECT * FROM public.effective_sender_decision(${OTHER}, 'vip@badco.example')`,
      ).toEqual([]);
    });
    it('fails closed while preserving stored mail if a sender lookup fails', async () => {
      await sql.unsafe(
        'ALTER TABLE public.sender_decisions RENAME TO sender_decisions_unavailable',
      );
      try {
        expect(await arrive()).toMatchObject({
          screening_status: 'held',
          auto_reply_suppressed: true,
        });
        expect(await alerts()).toEqual([{ browser: 0, ntfy: 0 }]);
      } finally {
        await sql.unsafe(
          'ALTER TABLE public.sender_decisions_unavailable RENAME TO sender_decisions',
        );
      }
    });
    it('pings once per affected user for a multi-row UPDATE or DELETE', async () => {
      await arrive();
      await arrive();
      await arrive({ user: OTHER });
      await sql`TRUNCATE realtime.pings`;
      await sql`UPDATE messages SET is_unread = false`;
      await sql`DELETE FROM messages WHERE user_id = ${OWNER}`;
      await sql`UPDATE messages SET is_unread = true WHERE false`;
      const pings = await sql`SELECT payload->>'op' AS op FROM realtime.pings ORDER BY 1`;
      expect(pings.map((row) => row.op)).toEqual(['DELETE', 'UPDATE', 'UPDATE']);
      expect(
        await sql`SELECT count(*)::int AS count FROM realtime.pings WHERE payload <> jsonb_build_object('op', payload->>'op')`,
      ).toEqual([{ count: 0 }]);
    });
    it('sends no ping for an UPDATE that only restamps search_indexed_at', async () => {
      const message = await arrive();
      await sql`TRUNCATE realtime.pings`;
      await sql`UPDATE messages SET search_indexed_at = now() WHERE id = ${message.id}`;
      expect(await sql`SELECT count(*)::int AS count FROM realtime.pings`).toEqual([{ count: 0 }]);
      await sql`UPDATE messages SET search_indexed_at = now(), is_unread = false WHERE id = ${message.id}`;
      expect(await sql`SELECT count(*)::int AS count FROM realtime.pings`).toEqual([{ count: 1 }]);
    });
    // 0090 dropped the resolver's SET search_path so the planner could inline
    // it. 0109 deliberately re-added SET search_path = pg_catalog, public
    // (security hardening), undoing that inlining; this pins what production
    // has. Whether to restore inlining is left to a follow-up.
    it('drops the unused search columns and trigram indexes, and pins the resolver search path', async () => {
      const [state] = await sql`SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('messages', 'documents')
          AND column_name = 'search') AS search_columns,
      (SELECT count(*)::int FROM pg_extension WHERE extname = 'pg_trgm') AS trgm,
      to_regclass('public.documents_user_updated_idx') IS NULL AS prefix_index_gone,
      to_regclass('public.document_files_folder_id_idx') IS NOT NULL AS folder_index,
      (SELECT proconfig FROM pg_proc
        WHERE oid = 'public.effective_sender_decision(uuid, text)'::regprocedure) AS config`;
      expect(state).toEqual({
        search_columns: 0,
        trgm: 0,
        prefix_index_gone: true,
        folder_index: true,
        config: ['search_path=pg_catalog, public'],
      });
    });
    it('pings for a body change alongside an indexing stamp, but skips stamp-only writes', async () => {
      const message = await arrive();
      await sql`TRUNCATE realtime.pings`;
      await sql`UPDATE messages SET search_indexed_at = now() WHERE id = ${message.id}`;
      expect(await sql`SELECT * FROM realtime.pings`).toHaveLength(0);
      await sql`UPDATE messages SET body_text = repeat('large body', 10000), search_indexed_at = now() + interval '1 second' WHERE id = ${message.id}`;
      expect(await sql`SELECT * FROM realtime.pings`).toHaveLength(1);
      expect((await sql`SELECT private FROM realtime.pings`)[0].private).toBe(true);
      await sql`TRUNCATE realtime.pings`;
      await sql`UPDATE messages SET body_html = '<b>changed</b>', search_indexed_at = now() + interval '2 seconds' WHERE id = ${message.id}`;
      expect(await sql`SELECT * FROM realtime.pings`).toHaveLength(1);
      expect((await sql`SELECT private FROM realtime.pings`)[0].private).toBe(true);
    });
    it('keeps new decision data private from browser roles', async () => {
      const [privacy] = await sql`SELECT relrowsecurity AS rls,
      has_table_privilege('anon', 'public.sender_decisions', 'SELECT') AS anon_read,
      has_table_privilege('authenticated', 'public.sender_decisions', 'INSERT') AS browser_write
      FROM pg_class WHERE oid = 'public.sender_decisions'::regclass`;
      expect(privacy).toEqual({ rls: true, anon_read: false, browser_write: false });
      const [resolver] = await sql`SELECT
      has_function_privilege('anon', 'public.effective_sender_decision(uuid, text)', 'EXECUTE') AS anon,
      has_function_privilege('authenticated', 'public.effective_sender_decision(uuid, text)', 'EXECUTE') AS browser`;
      expect(resolver).toEqual({ anon: false, browser: false });
    });
  },
);
