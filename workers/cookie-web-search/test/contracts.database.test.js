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

  it('searches only owned, live events, including location and description, with literal terms and date bounds', async () => {
    const other = await insertUser(sql);
    for (const user of [USER, other]) {
      const [calendar] =
        await sql`INSERT INTO calendars (user_id,name,color) VALUES (${user},'Care','#123456') RETURNING id`;
      await sql`INSERT INTO calendar_events (user_id,calendar,title,location,description,event_date,start_time,duration_minutes)
        VALUES (${user},${calendar.id},'Dentist','Bath','50% paid','2025-04-03','09:30',45)`;
    }
    const search = async (/** @type {string} */ q) =>
      expectContractResponse(
        'search.results',
        await handleSearch(
          sql,
          USER,
          new URL('https://search.example/search?scope=events&q=' + encodeURIComponent(q)),
          {},
        ),
      );
    const result = await search('DENTIST bath 50% after:2025-04-03 before:2025-04-04');
    expect(result.results).toEqual([
      {
        id: expect.any(String),
        type: 'event',
        title: 'Dentist',
        date: '2025-04-03',
        start: '09:30',
        allDay: false,
        location: 'Bath',
      },
    ]);
    for (const q of [
      'dentist before:2025-04-03',
      'dentist after:2025-04-04',
      '5% paid',
      'tag:Work dentist',
    ])
      expect((await search(q)).results).toEqual([]);
    await sql`UPDATE calendar_events SET title='Dentist checkup', start_time='00:00', duration_minutes=1440 WHERE user_id=${USER}`;
    expect((await search('"dentist checkup"')).results).toMatchObject([{ allDay: true }]);
    expect((await search('"dentist bath"')).results).toEqual([]);
    await sql`DELETE FROM calendar_events WHERE user_id=${USER}`;
    expect((await search('dentist')).results).toEqual([]);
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
