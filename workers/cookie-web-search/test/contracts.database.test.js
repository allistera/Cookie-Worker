// The search Worker's mail rows, built from real rows, against the API
// contracts in shared/contracts. GET /search?ids= hydrates the same rows a
// query does, without Meilisearch.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { handleSearch } from '../src/search.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('search Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('search contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('GET /search?ids=: mail rows in the list shape, expires_at included', async () => {
    const mail = await seedMailbox(sql, USER);
    const ids = [mail.promotion, mail.received, mail.reply, mail.bare].join(',');
    const response = await handleSearch(
      sql,
      USER,
      new URL(`https://search.example/search?ids=${ids}`),
      {},
    );
    const body = await expectContractResponse('search.emails', response);
    expect(body.emails).toHaveLength(4);
    expect(body.emails[0].expires_at).toEqual(expect.any(String));
  });
});
