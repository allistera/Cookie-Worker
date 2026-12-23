import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { handleList } from '../../cookie-web-emails/src/emails.js';
import { fetchSearchEmails } from '../../cookie-web-search/src/search.js';
import { patchMessage } from '../src/messages.js';
import { snoozeTasks } from '../src/smartSnooze.js';

describe.skipIf(!hasTestDatabase())('Smart Snooze', () => {
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('smart snooze');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  async function mail() {
    const thread = await insertThread(sql, { user_id: owner });
    const id = await insertMessage(sql, {
      user_id: owner,
      thread_id: thread,
      sent_at: new Date('2020-01-01'),
    });
    await sql`INSERT INTO message_ai(message_id,status,spam_verdict) VALUES(${id},'completed','inbox')`;
    return { id, thread };
  }
  const snooze = (id, smart_snooze) => patchMessage(sql, owner, { id, smart_snooze });
  const list = async (query) =>
    (await handleList(sql, owner, new URL('https://example.org/emails?' + query))).json();
  async function waiting(id) {
    const [row] = await sql`SELECT scheduled_for > now() AS waiting FROM messages WHERE id=${id}`;
    return row.waiting;
  }

  it('only wakes on a new inbound reply from the chosen address in this conversation', async () => {
    const { id, thread } = await mail();
    const address = 'ada@example.org';
    const reply = (extra = {}) =>
      insertMessage(sql, { user_id: owner, thread_id: thread, from_address: address, ...extra });
    await reply();
    await expectContractResponse(
      'messages.patch',
      await snooze(id, { kind: 'reply', target: address.toUpperCase() }),
    );
    await reply({ is_sent: true });
    await reply({ from_address: 'wrong@example.org' });
    await reply({ thread_id: await insertThread(sql, { user_id: owner }) });
    expect(await waiting(id)).toBe(true);
    expect((await list('folder=snoozed')).emails[0].smart_snooze.target).toBe(address);
    const [result] = await fetchSearchEmails(sql, owner, [id]);
    expect(result.smart_snooze).toMatchObject({ kind: 'reply', target: address });
    await reply();
    expect(await waiting(id)).toBe(false);
    const [awake] = await fetchSearchEmails(sql, owner, [id]);
    expect(awake.smart_snooze).toBeNull();
    expect((await list('limit=1')).emails[0].id).toBe(id);
  });

  it('counts a screened reply only once it joins the visible conversation', async () => {
    const { id, thread } = await mail();
    const address = 'screened@example.org';
    const old = await insertMessage(sql, {
      user_id: owner,
      thread_id: thread,
      from_address: address,
    });
    await sql`UPDATE messages SET screening_status='blocked' WHERE id=${old}`;
    await sql`INSERT INTO sender_decisions(user_id,address,decision) VALUES(${owner},${address},'blocked')`;
    await snooze(id, { kind: 'reply', target: address });
    await sql`UPDATE messages SET screening_status='allowed' WHERE id=${old}`;
    expect(await waiting(id)).toBe(true);
    const incoming = await insertMessage(sql, {
      // Ingest may have started its transaction before the mailbox lock.
      created_at: new Date('2020-01-01'),
      user_id: owner,
      thread_id: thread,
      from_address: address,
    });
    expect(await waiting(id)).toBe(true);
    await sql`UPDATE messages SET screening_status='allowed' WHERE id=${incoming}`;
    expect(await waiting(id)).toBe(false);
  });

  it('checks ownership, tracks repeating and ordinary tasks and releases deleted tasks', async () => {
    const { id } = await mail();
    const [task, foreign] =
      await sql`INSERT INTO task_items(user_id,content) VALUES (${owner},'Order train tickets'), (${other},'Private tickets') RETURNING id`;
    const params = new URLSearchParams({ message: id, q: 'tickets' });
    const result = await expectContractResponse(
      'messages.snoozeTasks',
      await snoozeTasks(sql, owner, params),
    );
    expect(result.tasks.map((t) => t.id)).toEqual([task.id]);
    expect((await snooze(id, { kind: 'task', target: foreign.id })).status).toBe(409);
    const condition = { kind: 'task', target: task.id };
    expect(
      (await patchMessage(sql, other, { id, smart_snooze: { kind: 'task', target: foreign.id } }))
        .status,
    ).toBe(404);
    await snooze(id, condition);
    expect(await waiting(id)).toBe(true);
    await sql`UPDATE task_items SET last_occurrence_completed_at=now() WHERE id=${task.id}`;
    expect(await waiting(id)).toBe(false);
    await snooze(id, condition);
    await sql`UPDATE task_items SET completed_at=now() WHERE id=${task.id}`;
    expect(await waiting(id)).toBe(false);
    expect((await snooze(id, condition)).status).toBe(409);
    await sql`UPDATE task_items SET completed_at=NULL WHERE id=${task.id}`;
    await snooze(id, condition);
    await sql`DELETE FROM task_items WHERE id=${task.id}`;
    expect(await waiting(id)).toBe(false);
  });

  it('uses the selected meeting end, follows changes and releases a skipped occurrence', async () => {
    const { id } = await mail();
    const [calendar] =
      await sql`INSERT INTO calendars(user_id,name,color) VALUES (${owner},'Meeting','#abcdef') RETURNING id`;
    const [event] =
      await sql`INSERT INTO calendar_events(user_id,calendar,title,event_date,start_time,duration_minutes,recurrence_rule)
      VALUES (${owner},${calendar.id},'Team','2099-07-01','23:30',90,'WEEKLY') RETURNING id`;
    const condition = {
      kind: 'event',
      target: event.id.toUpperCase() + ':2099-07-08',
      timeZone: 'Europe/London',
    };
    expect((await snooze(id, { ...condition, target: event.id + ':2099-07-09' })).status).toBe(409);
    const saved = await expectContractResponse('messages.patch', await snooze(id, condition));
    expect(saved.message.scheduled_for).toBe('2099-07-09T00:00:00.000Z');
    await sql`UPDATE calendar_events SET duration_minutes=120 WHERE id=${event.id}`;
    expect((await list('folder=inbox')).nextMeetingWake).toBe('2099-07-09T00:30:00.000Z');
    await sql`UPDATE calendar_events SET excluded_dates=ARRAY['2099-07-08'] WHERE id=${event.id}`;
    expect(await waiting(id)).toBe(false);
    expect((await snooze(id, condition)).status).toBe(409);
  });

  it('returns a snooze to the top of the inbox using the database clock', async () => {
    const { id } = await mail();
    await snooze(id, { kind: 'reply', target: 'wait@example.com' });
    const result = await expectContractResponse('messages.patch', await snooze(id, null));
    expect(result.message.smart_snooze).toBeNull();
    expect(await waiting(id)).toBe(false);
    // The reader offers Unsnooze for both timed and conditional waits.
    await patchMessage(sql, owner, { id, scheduled_for: '2099-01-01T12:00:00Z' });
    expect(await waiting(id)).toBe(true);
    expect((await snooze(id, null)).status).toBe(200);
    expect(await waiting(id)).toBe(false);
    expect((await list('limit=1')).emails[0].id).toBe(id);
  });

  it('a normal reschedule replaces a wait, while unrelated edits leave it alone', async () => {
    const { id, thread } = await mail();
    expect((await snooze(id, { kind: 'reply', target: 'invalid' })).status).toBe(400);
    await snooze(id, { kind: 'reply', target: 'first@example.org' });
    await patchMessage(sql, owner, { id, is_starred: true });
    expect(await waiting(id)).toBe(true);
    await patchMessage(sql, owner, { ids: [id], scheduled_for: '2099-03-01T10:00:00Z' });
    await insertMessage(sql, {
      user_id: owner,
      thread_id: thread,
      from_address: 'first@example.org',
    });
    expect(await waiting(id)).toBe(true);
    await patchMessage(sql, owner, { id, scheduled_for: null });
    expect(await waiting(id)).toBeNull();
  });
});
