/// <reference types="vite/client" />
import postgres from 'postgres';
import { expect, test, vi } from 'vitest';
import { handleInboxPause } from '../src/inboxPause.js';
import { deliverPendingNtfy } from '../src/ntfy.js';
import { handleNotificationEvent } from '../src/notificationEvents.js';
import { stubPublicDns } from './helpers.js';

const url = import.meta.env.SCREENING_RETENTION_TEST_DATABASE_URL;
test.skipIf(!url)(
  'Pause filters both queues and Resume never replays ordinary alerts',
  async () => {
    stubPublicDns();
    const db = postgres(/** @type {string} */ (url), { max: 1 });
    try {
      await db.begin(async (tx) => {
        const sql = /** @type {import('postgres').Sql} */ (/** @type {unknown} */ (tx));
        await sql.unsafe(`
        CREATE SCHEMA pause_test;
        SET LOCAL search_path = pause_test;
        CREATE FUNCTION effective_sender_decision(text, text) RETURNS TABLE(decision text)
          LANGUAGE sql AS $$ SELECT 'accepted'::text $$;
        CREATE TABLE users (id text PRIMARY KEY, prefs jsonb);
        INSERT INTO users VALUES ('a', '{"other":true}'), ('b', NULL);
        CREATE TABLE messages (
          id text, user_id text DEFAULT 'a', category_id text, scheduled_for timestamptz,
          follow_up_at timestamptz, subject text, body_text text, from_name text, from_address text,
          screening_status text DEFAULT 'allowed', thread_id text, is_unread boolean DEFAULT true,
          is_sent boolean DEFAULT false, is_archived boolean DEFAULT false, is_deleted boolean DEFAULT false);
        CREATE TABLE threads (id text, user_id text, is_muted boolean);
        CREATE TABLE message_ai (message_id text, priority text, spam_verdict text, status text, updated_at timestamptz);
        CREATE TABLE email_categories (id text, user_id text, name text, notifications_enabled boolean);
        INSERT INTO email_categories VALUES ('vip','a',' Important ',true), ('silent','a','Important',false);
        INSERT INTO messages(id,category_id) VALUES ('ordinary',NULL), ('rated',NULL), ('category','vip'), ('muted','silent');
        INSERT INTO messages(id,scheduled_for) VALUES ('due',now());
        INSERT INTO messages(id,user_id) VALUES ('other','b');
        UPDATE messages SET subject=id;
        INSERT INTO message_ai(message_id,priority) VALUES ('rated','high');
        CREATE TABLE ntfy_subscriptions (user_id text, enabled boolean DEFAULT true,
          server_url text DEFAULT 'https://ntfy.sh', topic text DEFAULT 'mail', access_token_encrypted text);
        INSERT INTO ntfy_subscriptions(user_id) VALUES ('a'),('b');
        CREATE TABLE ntfy_notification_events (event_id uuid DEFAULT gen_random_uuid(), message_id text,
          user_id text, created_at timestamptz DEFAULT clock_timestamp(), attempts integer DEFAULT 0,
          last_attempt_at timestamptz, published_at timestamptz, last_error text);
        CREATE TABLE browser_notification_events (event_id uuid, message_id text, user_id text,
          created_at timestamptz DEFAULT clock_timestamp(), claim_token uuid, claimed_until timestamptz);
      `);
        const toggle = (/** @type {boolean} */ paused) =>
          handleInboxPause(
            sql,
            'a',
            new Request('https://example.org/inbox-pause', {
              method: 'PUT',
              body: JSON.stringify({ paused }),
            }),
          );
        const fetchImpl = vi.fn(async (_url, _init) => new Response(null, { status: 200 }));
        await toggle(true);
        expect(
          await (
            await handleInboxPause(sql, 'a', new Request('https://example.org/inbox-pause'))
          ).json(),
        ).toEqual({ paused: true });
        await sql`INSERT INTO ntfy_notification_events(message_id,user_id) SELECT id,user_id FROM messages`;
        await sql`INSERT INTO browser_notification_events(event_id,message_id,user_id)
        SELECT event_id,message_id,user_id FROM ntfy_notification_events`;
        const claims = await sql`SELECT * FROM browser_notification_events WHERE user_id='a'`;
        for (const row of claims) {
          const response = await handleNotificationEvent(sql, 'a', {
            action: 'claim',
            eventId: row.event_id,
          });
          expect(response.status).toBe(['ordinary', 'muted'].includes(row.message_id) ? 204 : 200);
        }
        await deliverPendingNtfy(sql, { fetchImpl });
        expect(fetchImpl.mock.calls.map(([, init]) => init.headers['X-Title']).sort()).toEqual([
          'category',
          'due',
          'other',
          'rated',
        ]);
        await toggle(false);
        await sql`INSERT INTO messages(id,subject) VALUES ('new','New')`;
        await sql`INSERT INTO ntfy_notification_events(message_id,user_id) VALUES ('new','a')`;
        await toggle(false);
        fetchImpl.mockClear();
        await deliverPendingNtfy(sql, { fetchImpl });
        expect(fetchImpl.mock.calls.map(([, init]) => init.headers['X-Title'])).toEqual(['New']);
        const [user] = await sql`SELECT prefs FROM users WHERE id='a'`;
        expect(user.prefs.other).toBe(true);
        await sql`DROP SCHEMA pause_test CASCADE`;
      });
    } finally {
      vi.unstubAllGlobals();
      await db.end();
    }
  },
);
