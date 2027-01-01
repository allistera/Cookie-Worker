import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { listPeople } from '../src/people.js';

describe.skipIf(!hasTestDatabase())('searching people on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('people search');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('finds an address with an underscore as it was typed', async () => {
    const owner = await insertUser(sql);
    for (const address of ['first_last@example.com', 'firstxlast@example.com']) {
      await insertMessage(sql, {
        user_id: owner,
        thread_id: await insertThread(sql, { user_id: owner }),
        from_address: address,
      });
    }
    const response = await listPeople(
      sql,
      owner,
      new URL('https://messages.example/people?q=first_last'),
    );
    const { people } = await response.json();
    expect(people.map((/** @type {any} */ person) => person.address)).toEqual([
      'first_last@example.com',
    ]);
  });

  it('lists recent correspondents and saved contacts without unsaved old mail', async () => {
    const owner = await insertUser(sql);
    const oldSentAt = new Date(Date.now() - 400 * 86_400_000);
    await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      from_address: 'recent@example.com',
    });
    await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      from_address: 'old-only@example.com',
      sent_at: oldSentAt,
    });
    await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      from_address: 'saved@example.com',
      sent_at: oldSentAt,
    });
    await sql`
      INSERT INTO contact_insights (user_id, address, notes)
      VALUES (${owner}, 'saved@example.com', 'Met at summit')`;
    await sql`
      INSERT INTO contact_dates (user_id, address, label, kind, month, day)
      VALUES (${owner}, 'dated@example.com', 'Birthday', 'birthday', 3, 14)`;

    const response = await listPeople(sql, owner, new URL('https://messages.example/people'));
    const { people } = await response.json();
    const addresses = people.map((/** @type {any} */ person) => person.address).sort();
    expect(addresses).toEqual(['dated@example.com', 'recent@example.com', 'saved@example.com']);
  });
});
