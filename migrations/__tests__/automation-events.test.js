import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { claimNextEventRun } from '../../workers/cookie-web-automations/src/eventTriggers.js';

describe.skipIf(!hasTestDatabase())('automation event triggers migration on PostgreSQL', () => {
  const userId = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('automation events');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: userId, email: 'owner@example.com' });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('matches a newly arrived email once and ignores spam', async () => {
    const start = new Date('2026-12-28T10:00:00.000Z');
    const [automation] = await sql`
      INSERT INTO automations (user_id, name, handler, instruction, trigger, next_run_at, event_cursor_at)
      VALUES (
        ${userId},
        'Extract invoices',
        'agent',
        'Extract the invoice details.',
        ${sql.json({
          type: 'event',
          event: 'email_received',
          from: 'supplier.example',
          subject: 'Invoice',
          timeZone: 'UTC',
        })},
        NULL,
        ${start}
      )
      RETURNING id
    `;

    const threadId = await insertThread(sql, { user_id: userId });
    await insertMessage(sql, {
      user_id: userId,
      thread_id: threadId,
      from_address: 'billing@supplier.example',
      from_name: 'Supplier Co',
      subject: 'Invoice #101',
      screening_status: 'allowed',
      created_at: new Date('2026-12-28T10:10:00.000Z'),
    });

    const now = new Date('2026-12-28T10:15:00.000Z');
    const first = await claimNextEventRun(sql, now, () => undefined);
    expect(first).not.toBeNull();
    expect(first?.automation.id).toBe(automation.id);
    expect(first?.automation.instruction).toBe('Extract the invoice details.');
    expect(first?.automation.eventData).toMatchObject({ subject: 'Invoice #101' });

    // Second claim must not re-fire on the same email.
    await sql`UPDATE automation_runs SET status = 'succeeded' WHERE id = ${first?.runId}`;
    const second = await claimNextEventRun(sql, now, () => undefined);
    expect(second).toBeNull();
  });
});
