// The search Worker's mail rows, built from real rows, against the API
// contracts in shared/contracts. GET /search?ids= hydrates the same rows a
// query does, without Meilisearch.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { MESSAGES_INDEX } from '../../../shared/meili.js';
import { DOCUMENTS_INDEX } from '../../../shared/meili/documents.js';
import { TASKS_INDEX } from '../../../shared/meili/tasks.js';
import { handleSearch } from '../src/search.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('search Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {Awaited<ReturnType<typeof seedMailbox>>} */
  let mail;

  beforeAll(async () => {
    db = await createMigratedDatabase('search contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
    mail = await seedMailbox(sql, USER);
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('GET /search?ids=: mail rows in the list shape, expires_at included', async () => {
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

  it('GET /search?scope=&q=: mail, document and task results, and a verified mail page', async () => {
    const [document] = await sql`
      INSERT INTO documents (user_id, title, tags) VALUES (${USER}, 'Trip plan', ${['travel']})
      RETURNING id`;
    const [task] = await sql`
      INSERT INTO task_items (user_id, content, due_date) VALUES (${USER}, 'Book trains', '2026-03-02')
      RETURNING id`;
    /** @param {string} id @param {{name: string}} index */
    const hit = (id, index) => ({ id, _federation: { indexUid: index.name } });
    const hits = [
      hit(mail.received, MESSAGES_INDEX),
      hit(String(document.id), DOCUMENTS_INDEX),
      hit(String(task.id), TASKS_INDEX),
      hit(mail.promotion, MESSAGES_INDEX),
    ];
    // Meilisearch is stubbed; the rows come from Postgres.
    const deps = /** @type {any} */ ({
      federatedSearch: async (
        /** @type {any} */ _env,
        /** @type {any} */ _units,
        /** @type {{offset?: number}} */ { offset = 0 },
      ) => ({ hits: hits.slice(offset), estimatedTotalHits: hits.length }),
    });
    const search = (/** @type {string} */ query) =>
      handleSearch(sql, USER, new URL(`https://search.example/search?${query}`), {}, deps);

    const all = await expectContractResponse('search.results', await search('scope=all&q=trip'));
    expect(all.results.map((/** @type {any} */ result) => result.type)).toEqual([
      'email',
      'document',
      'task',
      'email',
    ]);
    const page = await expectContractResponse(
      'search.results',
      await search('scope=mail&mode=keyword&pagination=verified&limit=1&q=trip'),
    );
    expect(page).toMatchObject({ nextOffset: expect.any(Number), scanLimitReached: false });
    await expectContractResponse('search.results', await search('scope=tasks&q=tag%3Ax'));
    const refused = await search('scope=everything&q=trip');
    expect(refused.status).toBe(400);
    await expectContractResponse('error', refused);
  });
});
