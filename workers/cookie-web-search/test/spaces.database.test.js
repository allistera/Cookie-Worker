import { expectContractResponse } from '../../../shared/test/contracts.js';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { createRouter } from '../../../shared/router.js';
import { spaceRoutes } from '../src/spaces.js';

describe.skipIf(!hasTestDatabase())('Spaces', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  const router = createRouter(spaceRoutes);
  const attrs = { title: 'Japan holiday', icon: 'ms:work' };
  beforeAll(async () => {
    db = await createMigratedDatabase('spaces');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  /** @param {any} [data] */
  async function call(method, path = '', data = undefined, userId = owner) {
    const url = new URL('https://search.example/spaces' + path);
    const request = new Request(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return router.handle({
      sql,
      userId,
      url,
      request,
      env: /** @type {any} */ ({ OPENAI_API_KEY: 'test' }),
    });
  }

  it('rejects duplicate, invalid and unowned references', async () => {
    const [task] =
      await sql`INSERT INTO task_items (user_id,content) VALUES (${other},'Private') RETURNING id`;
    const ref = { kind: 'task', id: task.id };
    for (const items of [
      [ref],
      [ref, ref],
      [{ kind: 'unknown', id: task.id }],
      [{ kind: 'email', id: 'bad' }],
    ]) {
      expect((await call('POST', '', { ...attrs, items })).status).toBe(400);
    }
  });

  it('resolves live members, scopes questions and protects edits and deletion', async () => {
    const mail = await seedMailbox(sql, owner);
    const [attachment] = await sql`SELECT id FROM attachments WHERE message_id=${mail.received}`;
    await sql`INSERT INTO file_search_chunks (item_id,content) SELECT id,'Gate 24' FROM file_search_items WHERE attachment_id=${attachment.id}`;
    const [task] =
      await sql`INSERT INTO task_items (user_id,content) VALUES (${owner},'Pack') RETURNING id`;
    const [doc] =
      await sql`INSERT INTO documents (user_id,title) VALUES (${owner},'Itinerary') RETURNING id`;
    const [calendar] =
      await sql`INSERT INTO calendars (user_id,name,color) VALUES (${owner},'Trips','#123456') RETURNING id`;
    const [event] =
      await sql`INSERT INTO calendar_events (user_id,calendar,title,event_date,start_time,duration_minutes)
      VALUES (${owner},${calendar.id},'Departure','2027-02-05','08:00',45) RETURNING id`;
    const [file] =
      await sql`INSERT INTO document_files (user_id,name,size_bytes,object_key) VALUES (${owner},'Map.png',1,${crypto.randomUUID()}) RETURNING id`;
    const items = [
      { kind: 'email', id: mail.received },
      { kind: 'attachment', id: attachment.id },
      { kind: 'task', id: task.id },
      { kind: 'document', id: doc.id },
      { kind: 'event', id: event.id },
      { kind: 'file', id: file.id },
    ];
    const created = await call('POST', '', { ...attrs, items });
    expect(created.status).toBe(201);
    const space = /** @type {any} */ (await created.json());
    const path = '/' + space.id;
    expect(space.items.map((item) => item.title)).toEqual([
      'Train tickets',
      'tickets.pdf',
      'Pack',
      'Itinerary',
      'Departure',
      'Map.png',
    ]);
    expect(space.items[1].meta.messageId).toBe(mail.received);
    expect(await (await call('GET', '', undefined, other)).json()).toEqual({ spaces: [] });
    expect((await call('GET', path, undefined, other)).status).toBe(404);
    expect((await call('DELETE', path, { revision: 1 }, other)).status).toBe(404);
    await sql`UPDATE task_items SET content='Pack sandals' WHERE id=${task.id}`;
    await sql`DELETE FROM documents WHERE id=${doc.id}`;
    expect(await (await call('GET', path)).json()).toMatchObject({
      items: expect.arrayContaining([
        { ...items[3], unavailable: true, meta: {}, title: 'Unavailable item' },
      ]),
    });
    const question = {
      question: 'Which gate?',
      revision: 1,
      items: [{ kind: 'email', id: mail.promotion }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ choices: [{ message: { content: 'Gate 24 [2]' } }] })),
    );
    expect((await call('POST', path + '/ask', question, other)).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    const answer = await call('POST', path + '/ask', question);
    await expectContractResponse('spaces.ask', answer);
    expect(await answer.json()).toEqual({
      answer: 'Gate 24 [2]',
      sources: items.filter((item) => item.kind !== 'document'),
    });
    const prompt = String(vi.mocked(fetch).mock.calls[0][1]?.body);
    expect(prompt).toContain('Pack sandals');
    expect(prompt).toContain('Gate 24');
    expect(prompt).not.toMatch(/Sale ends soon|Itinerary|blob.example/);
    const update = { ...attrs, title: 'Tokyo', items: [items[0]], revision: 1 };
    expect((await call('PUT', path, update)).status).toBe(200);
    expect((await call('PUT', path, update)).status).toBe(409);
    expect((await call('POST', path + '/ask', question)).status).toBe(409);
    expect((await call('DELETE', path, { revision: 1 })).status).toBe(409);
    await sql`UPDATE messages SET is_deleted=true WHERE id=${mail.received}`;
    expect(
      await (await call('POST', path + '/ask', { ...question, revision: 2 })).json(),
    ).toMatchObject({ sources: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await call('DELETE', path, { revision: 2 })).status).toBe(200);
    expect((await call('GET', path)).status).toBe(404);
    expect(await sql`SELECT id FROM messages WHERE id=${mail.received}`).toHaveLength(1);
  });

  it('refuses a create once the account already has 100 Spaces', async () => {
    const capped = crypto.randomUUID();
    await insertUser(sql, { id: capped });
    await sql`INSERT INTO spaces (user_id,title,icon,items)
      SELECT ${capped}, 'Space ' || n, 'ms:work', '[]'::jsonb FROM generate_series(1, 100) AS n`;
    const refused = await call('POST', '', { ...attrs, items: [] }, capped);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'You can create up to 100 Spaces.' });
    const [{ count }] =
      await sql`SELECT count(*)::int AS count FROM spaces WHERE user_id=${capped}`;
    expect(count).toBe(100);
  });
});

describe.skipIf(!hasTestDatabase())('Space create cap', () => {
  it('lets only one of two concurrent creates take the last slot', async () => {
    const db = await createMigratedDatabase('space cap');
    const admin = postgres(db.url, { max: 1, onnotice: () => undefined });
    const connect = () => postgres(db.url, { max: 1, onnotice: () => undefined });
    const clients = [connect(), connect()];
    const owner = crypto.randomUUID();
    const router = createRouter(spaceRoutes);
    try {
      await insertUser(admin, { id: owner });
      await admin`INSERT INTO spaces (user_id,title,icon,items)
        SELECT ${owner}, 'Space ' || n, 'ms:work', '[]'::jsonb FROM generate_series(1, 99) AS n`;
      const responses = await Promise.all(
        clients.map((sql, i) => {
          const url = new URL('https://search.example/spaces');
          const request = new Request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Race ' + i, icon: 'ms:work', items: [] }),
          });
          return router.handle({
            sql,
            userId: owner,
            url,
            request,
            env: /** @type {any} */ ({}),
          });
        }),
      );
      expect(responses.map((response) => response.status).sort()).toEqual([201, 400]);
      const refused = responses.find((response) => response.status === 400);
      if (!refused) throw new Error('expected a refused Space create');
      expect(await refused.json()).toEqual({ error: 'You can create up to 100 Spaces.' });
      const [{ count }] =
        await admin`SELECT count(*)::int AS count FROM spaces WHERE user_id=${owner}`;
      expect(count).toBe(100);
    } finally {
      await Promise.all(clients.map((sql) => sql.end({ timeout: 2 })));
      await admin.end({ timeout: 2 });
      await db.drop();
    }
  }, 20_000);
});
