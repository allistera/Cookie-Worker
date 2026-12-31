// Deleting mail for good on real Postgres: its attachments go with it, so mail
// that a scheduled forward still has to send must stay until that has gone.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { deleteRecycleBinItems, purgeExpiredRecycleBin } from '../src/recycleBin.js';

const OWNER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('deleting mail that a scheduled email attaches', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {string} */
  let held;
  /** @type {string} */
  let free;
  beforeAll(async () => {
    db = await createMigratedDatabase('recycle bin mail');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  async function deletedMail() {
    return insertMessage(sql, {
      user_id: OWNER,
      thread_id: await insertThread(sql, { user_id: OWNER }),
      is_deleted: true,
      deleted_at: new Date(Date.now() - 31 * 86_400_000),
    });
  }
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: OWNER });
    held = await deletedMail();
    free = await deletedMail();
    const [file] = await sql`INSERT INTO attachments (message_id, filename, blob_url)
      VALUES (${held}, 'plan.pdf', 'mail-attachments/plan/0') RETURNING id`;
    const [send] = await sql`INSERT INTO scheduled_sends
      (user_id, to_addresses, subject, body_text, scheduled_for)
      VALUES (${OWNER}, 'friend@example.com', 'Fwd: Plan', 'See attached',
        now() + interval '1 day') RETURNING id`;
    await sql`INSERT INTO scheduled_send_attachments (scheduled_send_id, attachment_id, position)
      VALUES (${send.id}, ${file.id}, 0)`;
  });

  const left = async () => (await sql`SELECT id FROM messages ORDER BY id`).map((row) => row.id);
  const sent = () => sql`UPDATE scheduled_sends SET status = 'sent'`;

  it('keeps it through the cron until the email has gone', async () => {
    expect((await purgeExpiredRecycleBin(sql)).emails).toBe(1);
    expect(await left()).toEqual([held]);
    await sent();
    expect((await purgeExpiredRecycleBin(sql)).emails).toBe(1);
    expect(await left()).toEqual([]);
  });

  it('keeps it when the bin is emptied', async () => {
    const response = await deleteRecycleBinItems(sql, OWNER, { empty: true });
    expect(await response.json()).toEqual({ deleted: 1 });
    expect(await left()).toEqual([held]);
  });

  it('refuses to delete it alone, and says why', async () => {
    const refused = await deleteRecycleBinItems(sql, OWNER, { type: 'email', id: held });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain('scheduled email');
    expect(await left()).toContain(held);

    const other = await deleteRecycleBinItems(sql, OWNER, { type: 'email', id: free });
    expect(other.status).toBe(200);
    await sent();
    const later = await deleteRecycleBinItems(sql, OWNER, { type: 'email', id: held });
    expect(later.status).toBe(200);
    expect(await left()).toEqual([]);
  });
});
