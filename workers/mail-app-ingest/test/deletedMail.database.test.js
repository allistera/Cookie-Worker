// Mail the user deleted before it was sorted: nothing should sort it, and
// nothing should report it as waiting.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { checkPendingEnrichment } from '../src/inboundHealth.js';
import { recoverPendingEnrichment } from '../src/worker.js';

const owner = crypto.randomUUID();
const OWNER_EMAIL = 'deleted-mail@example.com';

describe.skipIf(!hasTestDatabase())('unsorted mail the user deleted', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('deleted mail');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: owner, email: OWNER_EMAIL });
  });

  /** @param {boolean} isDeleted */
  async function unsorted(isDeleted) {
    const id = await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      from_address: 'a@example.com',
      is_deleted: isDeleted,
    });
    await sql`
      INSERT INTO message_ai (message_id, status, provider, created_at, updated_at)
      VALUES (${id}, 'pending', 'openai', now() - interval '2 hours', now() - interval '2 hours')`;
    return id;
  }

  it('is left alone by the recovery cron, which still takes the rest', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 })),
    );
    const deleted = await unsorted(true);
    const kept = await unsorted(false);

    await recoverPendingEnrichment(
      /** @type {any} */ ({
        HYPERDRIVE: { connectionString: db.url },
        OPENAI_API_KEY: 'key',
        OWNER_EMAIL,
      }),
    );

    const touched = await sql`
      SELECT message_id FROM message_ai WHERE updated_at > now() - interval '1 hour'`;
    expect(touched.map((row) => row.message_id)).toEqual([kept]);
    expect(touched.map((row) => row.message_id)).not.toContain(deleted);
  });

  it('is not counted as a sorting backlog', async () => {
    await unsorted(true);
    const options = { maxMinutes: 60, now: new Date() };
    expect((await checkPendingEnrichment(sql, options)).pending).toBe(0);
    await unsorted(false);
    expect((await checkPendingEnrichment(sql, options)).pending).toBe(1);
  });
});
