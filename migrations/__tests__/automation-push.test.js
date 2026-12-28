import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { insertUser } from '../../test/database/fixtures.js';
import {
  deliverAutomationPushes,
  handlePushEvent,
  sendPushNotification,
} from '../../workers/cookie-web-notifications/src/push.js';

describe.skipIf(!hasTestDatabase())('automation push notifications migration on PostgreSQL', () => {
  const userId = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('automation push');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: userId, email: 'owner@example.com' });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('queues, claims, and acknowledges a browser push event once', async () => {
    /** @type {any[]} */
    const pushed = [];
    const env = {
      INBOX_HUB: {
        getByName: () => ({
          broadcast: async (/** @type {any} */ payload) => {
            pushed.push(payload);
            return 1;
          },
        }),
      },
    };

    const sendResponse = await sendPushNotification(
      sql,
      userId,
      {
        title: 'Eye break',
        body: 'Look at something 20 feet away for 20 seconds.',
        channel: 'browser',
        path: '/automations',
      },
      { ntfy: { baseUrl: 'https://ntfy.example.com' }, env },
    );
    expect(sendResponse.status).toBe(200);
    const sentBody = await sendResponse.json();
    expect(sentBody.browser.queued).toBe(true);
    expect(sentBody.browser.deliveredTabs).toBe(1);
    const eventId = sentBody.browser.eventId;
    expect(pushed).toEqual([{ op: 'PUSH', event_id: eventId }]);

    const claimResponse = await handlePushEvent(sql, userId, { action: 'claim', eventId });
    expect(claimResponse.status).toBe(200);
    const claimed = await claimResponse.json();
    expect(claimed.notification).toEqual({
      title: 'Eye break',
      body: 'Look at something 20 feet away for 20 seconds.',
      path: '/automations',
    });

    // A second tab claiming within the 30s lease gets 204.
    const secondClaim = await handlePushEvent(sql, userId, { action: 'claim', eventId });
    expect(secondClaim.status).toBe(204);

    // Acknowledge marks shown_at so future cron ticks do not re-ping it.
    const ackResponse = await handlePushEvent(sql, userId, {
      action: 'ack',
      eventId,
      claimToken: claimed.claimToken,
    });
    expect(ackResponse.status).toBe(204);

    pushed.length = 0;
    await deliverAutomationPushes(sql, env);
    expect(pushed).toEqual([]);
  });
});
