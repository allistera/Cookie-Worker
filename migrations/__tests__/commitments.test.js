import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { scanCommitments } from '../../shared/commitments.js';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { handleCommitments } from '../../workers/cookie-web-messages/src/commitments.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const thread = crypto.randomUUID();
const refund = "I'll get that refund processed tomorrow.";

describe.skipIf(!hasTestDatabase())('commitments on PostgreSQL', () => {
  let db;
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('commitments');
    sql = postgres(db.url, { max: 1 });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
    await insertThread(sql, { id: thread, user_id: owner });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await sql`TRUNCATE messages, message_ai, api_rate_limits CASCADE`;
  });

  function add(text, values = {}) {
    return insertMessage(sql, { user_id: owner, thread_id: thread, body_text: text, ...values });
  }
  async function call(method = 'GET', body = undefined, user = owner) {
    return handleCommitments(
      new Request('https://example.test/messages/commitments', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      sql,
      user,
      'key',
    );
  }
  async function list(user = owner) {
    const res = await call('GET', undefined, user);
    return (await res.json()).commitments;
  }
  const scan = () => scanCommitments(sql, owner, 'key', 'gpt-6-luna');
  function mockModel(promises) {
    const mock = vi.fn(async () => Response.json({ output_text: JSON.stringify({ promises }) }));
    vi.stubGlobal('fetch', mock);
    return mock;
  }

  it('scans archived mail once, preserves open promises through replies, closes on confirmation and supports reopening', async () => {
    const id = await add(refund, { sent_at: new Date('2026-06-30T23:30:00Z') });
    await add(refund, { screening_status: 'held' });
    await add(refund, { is_deleted: true });
    await add(refund, { user_id: other });
    const spam = await add(refund);
    await sql`INSERT INTO message_ai (message_id, spam_verdict) VALUES (${spam}, 'spam')`;
    const mock = mockModel([{ source: 0, quote: refund }]);
    expect(await (await call('POST')).json()).toEqual({ checked: 1, more: false });
    expect(await scan()).toEqual({ checked: 0, more: false });
    expect(mock).toHaveBeenCalledTimes(1);
    const [item] = await list();
    expect(item).toMatchObject({
      status: 'open',
      dueOn: '2026-07-02',
      message: { id, is_sent: false },
    });
    expect(await list(other)).toEqual([]);
    expect((await call('PATCH', { id: item.id, status: 'completed' }, other)).status).toBe(404);

    await add("We're looking into it.");
    mockModel([]);
    await scan();
    expect(await list()).toMatchObject([{ status: 'open' }]);
    const evidence = 'The refund has been processed.';
    await add(evidence);
    mockModel([{ source: 0, quote: refund, completedBy: 1, evidence }]);
    await scan();
    expect(await list()).toMatchObject([{ status: 'completed', autoCompleted: true }]);
    await call('PATCH', { id: item.id, status: 'open' });
    expect(await list()).toMatchObject([{ status: 'open', autoCompleted: false }]);
    await sql`UPDATE messages SET screening_status='blocked' WHERE id=${id}`;
    expect(await list()).toEqual([]);
  });

  it('retries failed extraction, retains manual dismissal and excludes Bcc', async () => {
    await add(refund, {
      is_sent: true,
      recipients: {
        to: [{ address: 'to@example.com' }],
        bcc: [{ address: 'private@example.com' }],
      },
    });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 500 }));
    await expect(scan()).rejects.toThrow();
    mockModel([{ source: 0, quote: refund }]);
    await scan();
    const [item] = await list();
    expect(item.message.is_sent).toBe(true);
    expect(item.message.recipients).not.toHaveProperty('bcc');
    await call('PATCH', { id: item.id, status: 'dismissed' });
    await add('Done!');
    await scan();
    expect(await list()).toMatchObject([{ status: 'dismissed' }]);
  });
});
