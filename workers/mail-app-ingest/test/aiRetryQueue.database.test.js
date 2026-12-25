import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { claimForRetry } from '../src/aiRetryQueue.js';
import { MAX_ENRICHMENT_ATTEMPTS } from '../src/enrich.js';

const owner = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('claiming a message for an AI sorting retry', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('ai retry queue');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: owner });
  });

  /**
   * A stored message and its message_ai row, last touched `age` seconds ago.
   * @param {Record<string, any>} fields
   * @param {number} [age]
   */
  async function message(fields, age = 45) {
    const id = await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      message_id: '<one@example.com>',
      from_address: 'a@example.com',
      subject: 'Hi',
      body_text: 'Body',
    });
    await sql`INSERT INTO message_ai ${sql({ message_id: id, provider: 'openai', ...fields })}`;
    await sql`
      UPDATE message_ai SET updated_at = now() - make_interval(secs => ${age})
      WHERE message_id = ${id}`;
    return id;
  }

  it.each([
    { status: 'pending' },
    { status: 'failed', enrichment_attempts: MAX_ENRICHMENT_ATTEMPTS - 1 },
  ])('claims an unsorted message once: $status', async (fields) => {
    const id = await message(fields);

    expect(await claimForRetry(sql, id)).toEqual({
      state: 'claimed',
      record: {
        messageId: '<one@example.com>',
        fromAddress: 'a@example.com',
        subject: 'Hi',
        bodyText: 'Body',
      },
    });

    const [{ fresh }] = await sql`
      SELECT updated_at > now() - interval '5 seconds' AS fresh
      FROM message_ai WHERE message_id = ${id}`;
    expect(fresh).toBe(true);
    expect(await claimForRetry(sql, id)).toEqual({ state: 'busy' });
  });

  it('leaves a message another run touched moments ago', async () => {
    expect(await claimForRetry(sql, await message({ status: 'pending' }, 10))).toEqual({
      state: 'busy',
    });
  });

  it.each([
    ['sorted', { status: 'completed' }],
    ['ruled on by the user', { status: 'completed', provider: 'user' }],
    ['out of attempts', { status: 'failed', enrichment_attempts: MAX_ENRICHMENT_ATTEMPTS }],
  ])('has nothing to do for a message already %s', async (_name, fields) => {
    expect(await claimForRetry(sql, await message(fields))).toEqual({ state: 'finished' });
  });

  it('has nothing to do for a message the user deleted', async () => {
    const id = await message({ status: 'pending' });
    await sql`UPDATE messages SET is_deleted = true WHERE id = ${id}`;
    expect(await claimForRetry(sql, id)).toEqual({ state: 'finished' });
  });

  it('has nothing to do for a message that is gone', async () => {
    const id = await message({ status: 'pending' });
    await sql`DELETE FROM messages WHERE id = ${id}`;
    expect(await claimForRetry(sql, id)).toEqual({ state: 'finished' });
    expect(await claimForRetry(sql, crypto.randomUUID())).toEqual({ state: 'finished' });
  });
});
