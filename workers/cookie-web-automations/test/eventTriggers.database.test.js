import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { claimNextEventRun } from '../src/eventTriggers.js';

const USER = '11111111-1111-4111-8111-111111111111';
const MINUTE = 60_000;

// Real Postgres: which mail an automation still sees depends on the cursor the
// last claim stored, read back by the next one.
describe.skipIf(!hasTestDatabase())('email triggers on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {number} */
  let start;
  beforeAll(async () => {
    db = await createMigratedDatabase('event triggers');
    sql = postgres(db.url, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: USER });
    start = Date.now();
  });

  /** @param {number} minutes */
  const at = (minutes) => new Date(start + minutes * MINUTE);

  /** @param {Date} cursor */
  async function automation(cursor) {
    await sql`
      INSERT INTO automations (user_id, name, handler, instruction, trigger, event_cursor_at)
      VALUES (${USER}, 'Mail', 'agent', 'File it.',
        ${sql.json({ type: 'event', event: 'email_received', timeZone: 'UTC' })}, ${cursor})`;
  }

  /** @param {string} subject @param {Date} arrived */
  const mail = async (subject, arrived) =>
    insertMessage(sql, {
      user_id: USER,
      thread_id: await insertThread(sql, { user_id: USER }),
      subject,
      screening_status: 'allowed',
      created_at: arrived,
    });

  /** Claims as one cron tick would, and lets the run finish. @param {Date} now */
  async function tick(now) {
    const claim = await claimNextEventRun(sql, now, vi.fn());
    if (!claim) return null;
    await sql`UPDATE automation_runs SET status = 'succeeded', finished_at = now()
      WHERE id = ${claim.runId}`;
    return /** @type {any} */ (claim.automation.triggerInput).subject;
  }

  it('runs once for every email that arrived between two ticks', async () => {
    await automation(at(-60));
    await mail('One', at(-59));
    await mail('Two', at(-58));
    await mail('Three', at(-57));
    expect(await tick(at(0))).toBe('One');
    expect(await tick(at(5))).toBe('Two');
    expect(await tick(at(10))).toBe('Three');
    expect(await tick(at(15))).toBeNull();
  });

  it('still runs for an email whose enrichment finished after later mail was handled', async () => {
    await automation(at(-60));
    const slow = await mail('Slow', at(-4));
    await sql`INSERT INTO message_ai (message_id, status, created_at)
      VALUES (${slow}, 'pending', ${at(-4)})`;
    await mail('Quick', at(-3));
    expect(await tick(at(0))).toBe('Quick');
    expect(await tick(at(1))).toBeNull();
    await sql`UPDATE message_ai SET status = 'completed' WHERE message_id = ${slow}`;
    expect(await tick(at(5))).toBe('Slow');
    expect(await tick(at(10))).toBeNull();
  });

  it('never runs for mail that arrived before the automation was switched on', async () => {
    await mail('Before', at(-6));
    await automation(at(-5));
    expect(await tick(at(0))).toBeNull();
    expect(await tick(at(5))).toBeNull();
    expect(await tick(at(120))).toBeNull();
    const [{ cursor }] = await sql`SELECT event_cursor_at AS cursor FROM automations`;
    expect(cursor.getTime()).toBeGreaterThan(at(-5).getTime());
  });
});
