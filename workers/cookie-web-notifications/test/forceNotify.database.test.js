import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { handleNotificationEvent } from '../src/notificationEvents.js';
import { deliverPendingNtfy } from '../src/ntfy.js';
import { stubPublicDns } from './helpers.js';

/**
 * Each case builds one unread, allowed message with a notification event on
 * both tables, applies `setup`, and reports whether the browser claim and the
 * ntfy delivery let it through.
 *
 * @typedef {{muted?: boolean, categoryOff?: boolean, spam?: boolean, blocked?: boolean,
 *   archived?: boolean, deleted?: boolean, snoozed?: boolean, unsortedForMinutes?: number,
 *   force: boolean}} Case
 */

describe.skipIf(!hasTestDatabase())('force_notify on the notification queries', () => {
  /** @type {any} */ let db;
  /** @type {any} */ let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('force notify');
    sql = postgres(db.url, { max: 2 });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql?.end();
    await db?.drop();
  });

  /** @param {Case} c */
  async function build(c) {
    const userId = await insertUser(sql);
    await sql`INSERT INTO ntfy_subscriptions (user_id, topic, server_url)
      VALUES (${userId}, ${'topic-' + userId.slice(0, 8)}, 'https://ntfy.example')`;
    const threadId = await insertThread(sql, { user_id: userId, is_muted: Boolean(c.muted) });
    let categoryId = null;
    if (c.categoryOff) {
      [{ id: categoryId }] = await sql`
        INSERT INTO email_categories (user_id, name, color, notifications_enabled)
        VALUES (${userId}, 'Quiet', '#888888', false) RETURNING id`;
    }
    const sender = `s-${userId.slice(0, 8)}@example.com`;
    const messageId = await insertMessage(sql, {
      user_id: userId,
      thread_id: threadId,
      from_address: sender,
      is_unread: true,
      is_archived: Boolean(c.archived),
      is_deleted: Boolean(c.deleted),
      category_id: categoryId,
      scheduled_for: c.snoozed ? new Date(Date.now() + 86_400_000) : null,
    });
    if (c.blocked) {
      await sql`INSERT INTO sender_decisions (user_id, address, decision)
        VALUES (${userId}, ${sender}, 'blocked')`;
    }
    if (c.spam) {
      await sql`INSERT INTO message_ai (message_id, status, spam_verdict)
        VALUES (${messageId}, 'completed', 'spam')
        ON CONFLICT (message_id) DO UPDATE SET spam_verdict = 'spam', status = 'completed'`;
    }
    if (c.unsortedForMinutes !== undefined) {
      // A sorting retry re-stamps updated_at, so it is recent either way.
      await sql`INSERT INTO message_ai (message_id, status, created_at, updated_at)
        VALUES (${messageId}, 'pending',
          now() - make_interval(mins => ${c.unsortedForMinutes}), now())`;
    }
    // Insert triggers may already have queued events, so upsert on message_id.
    const [browser] = await sql`
      INSERT INTO browser_notification_events (user_id, message_id, force_notify)
      VALUES (${userId}, ${messageId}, ${c.force})
      ON CONFLICT (message_id) DO UPDATE SET force_notify = EXCLUDED.force_notify
      RETURNING event_id`;
    await sql`
      INSERT INTO ntfy_notification_events (user_id, message_id, force_notify)
      VALUES (${userId}, ${messageId}, ${c.force})
      ON CONFLICT (message_id) DO UPDATE SET force_notify = EXCLUDED.force_notify`;
    return { userId, messageId, browserEventId: browser.event_id };
  }

  /** @param {Case} c */
  async function outcome(c) {
    const { userId, browserEventId, messageId } = await build(c);
    const claim = await handleNotificationEvent(sql, userId, {
      action: 'claim',
      eventId: browserEventId,
    });
    stubPublicDns();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPendingNtfy(sql, { baseUrl: 'https://ntfy.example', fetchImpl, limit: 1000 });
    const [event] = await sql`
      SELECT published_at FROM ntfy_notification_events WHERE message_id = ${messageId}`;
    return { claimed: claim.status === 200, delivered: Boolean(event?.published_at) };
  }

  test('forced event claims and delivers in a muted thread', async () => {
    expect(await outcome({ muted: true, force: true })).toEqual({
      claimed: true,
      delivered: true,
    });
  });

  test('forced event claims and delivers in a category with notifications off', async () => {
    expect(await outcome({ categoryOff: true, force: true })).toEqual({
      claimed: true,
      delivered: true,
    });
  });

  test('unforced event is still refused in a muted thread or quiet category', async () => {
    expect(await outcome({ muted: true, force: false })).toEqual({
      claimed: false,
      delivered: false,
    });
    expect(await outcome({ categoryOff: true, force: false })).toEqual({
      claimed: false,
      delivered: false,
    });
  });

  test.each([
    [4, false],
    [6, true],
  ])('mail still unsorted after %i minutes notifies: %s', async (minutes, notifies) => {
    expect(await outcome({ unsortedForMinutes: minutes, force: false })).toEqual({
      claimed: notifies,
      delivered: notifies,
    });
  });

  test.each([
    ['spam', { spam: true }],
    ['blocked', { blocked: true }],
    ['archived', { archived: true }],
    ['snoozed', { snoozed: true }],
  ])('forced event still refused for %s', async (_name, extra) => {
    expect(await outcome({ muted: true, force: true, ...extra })).toEqual({
      claimed: false,
      delivered: false,
    });
  });
});
