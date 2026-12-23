// GET /timeline's queries against the migrated schema.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { handleTimeline, loadTimeline, parseTimelineQuery } from '../src/timeline.js';

const USER = crypto.randomUUID();
const OTHER = crypto.randomUUID();

/** @param {string} query */
const parsed = (query) =>
  /** @type {import('../src/timeline.js').TimelineQuery} */ (
    parseTimelineQuery(new URL(`https://search.test/timeline?${query}`))
  );
const day = (/** @type {number} */ offset) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const AROUND_NOW = `from=${day(-1)}&to=${day(2)}&timeZone=UTC`;

describe.skipIf(!hasTestDatabase())('timeline on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  let thread = '';

  beforeAll(async () => {
    db = await createMigratedDatabase('timeline');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
    await insertUser(sql, { id: OTHER });
    thread = await insertThread(sql, { user_id: USER });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  const message = (/** @type {Record<string, any>} */ fields) =>
    insertMessage(sql, {
      user_id: USER,
      thread_id: thread,
      screening_status: 'allowed',
      ...fields,
    });

  it("places items in the caller's local day", async () => {
    // 23:30 in Berlin on the 22nd is 22:30 UTC.
    const id = await message({ subject: 'Late note', sent_at: new Date('2026-12-22T22:30:00Z') });
    const on22 = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-22&to=2026-12-23&timeZone=Europe/Berlin'),
    );
    const on23 = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-23&to=2026-12-24&timeZone=Europe/Berlin'),
    );
    expect(on22.items.map((item) => item.ref)).toContain(id);
    expect(on23.items.map((item) => item.ref)).not.toContain(id);
  });

  it('lists received and sent mail, and leaves out deleted, spam, unscreened and scheduled mail', async () => {
    const at = new Date('2026-12-10T10:00:00Z');
    const received = await message({
      subject: 'Proposal',
      from_name: 'James',
      from_address: 'james@example.com',
      sent_at: at,
    });
    const sent = await message({
      subject: 'Revised proposal',
      is_sent: true,
      from_address: 'me@example.com',
      recipients: sql.json({
        to: [{ name: 'James', address: 'james@example.com' }],
        cc: ['Boss@Example.com'],
      }),
      sent_at: at,
    });
    const deleted = await message({ subject: 'Gone', is_deleted: true, sent_at: at });
    const spam = await message({ subject: 'Win', sent_at: at });
    await sql`INSERT INTO message_ai (message_id, spam_verdict) VALUES (${spam}, 'spam')`;
    const held = await message({ subject: 'Held', sent_at: at, screening_status: 'held' });
    const later = await message({
      subject: 'Later',
      is_sent: true,
      sent_at: at,
      scheduled_for: new Date(Date.now() + 86_400_000),
    });
    const other = await insertMessage(sql, {
      user_id: OTHER,
      thread_id: await insertThread(sql, { user_id: OTHER }),
      screening_status: 'allowed',
      sent_at: at,
    });

    const { items } = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-10&to=2026-12-11&timeZone=UTC'),
    );
    const refs = items.map((item) => item.ref);
    expect(refs).toEqual(expect.arrayContaining([received, sent]));
    for (const hidden of [deleted, spam, held, later, other]) expect(refs).not.toContain(hidden);
    expect(items.find((item) => item.ref === sent)).toMatchObject({
      kind: 'mail_sent',
      person: { name: 'James', address: 'james@example.com' },
    });

    const byCc = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-10&to=2026-12-11&timeZone=UTC&person=boss@example.com'),
    );
    expect(byCc.items.map((item) => item.ref)).toEqual([sent]);
  });

  it('reads recipients stored as a JSON string by old ingest', async () => {
    const id = await message({
      subject: 'Old send',
      is_sent: true,
      sent_at: new Date('2026-12-12T09:00:00Z'),
      recipients: sql.json(JSON.stringify({ to: [{ name: 'Ann', address: 'ann@example.com' }] })),
    });
    const { items } = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-12&to=2026-12-13&timeZone=UTC&person=ann@example.com'),
    );
    expect(items).toMatchObject([{ ref: id, person: { name: 'Ann', address: 'ann@example.com' } }]);
  });

  it('lists task activity with its project, but not edits', async () => {
    const [{ id: project }] = await sql`
      INSERT INTO task_projects (user_id, name) VALUES (${USER}, 'Website') RETURNING id`;
    const [{ id: task }] = await sql`
      INSERT INTO task_items (user_id, content, project_id) VALUES (${USER}, 'Review proposal', ${project})
      RETURNING id`;
    await sql`UPDATE task_items SET content = 'Review the proposal' WHERE id = ${task}`;
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${task}`;

    const { items } = await loadTimeline(
      sql,
      USER,
      parsed(AROUND_NOW + '&types=task_created,task_completed,task_reopened,task_deleted'),
    );
    const mine = items.filter((item) => item.ref === task);
    expect(mine.map((item) => item.kind).sort()).toEqual(['task_completed', 'task_created']);
    expect(mine[0].project).toEqual({ id: project, name: 'Website' });

    const byProject = await loadTimeline(sql, USER, parsed(`${AROUND_NOW}&project=${project}`));
    expect(byProject.items.every((item) => item.ref === task)).toBe(true);
    expect(byProject.items).toHaveLength(2);
  });

  it('keeps deleted tasks by their recorded title', async () => {
    const [{ id: task }] = await sql`
      INSERT INTO task_items (user_id, content) VALUES (${USER}, 'Throwaway') RETURNING id`;
    await sql`DELETE FROM task_items WHERE id = ${task}`;
    const { items } = await loadTimeline(
      sql,
      USER,
      parsed(AROUND_NOW + '&types=task_created,task_deleted'),
    );
    const gone = items.filter((item) => item.title === 'Throwaway');
    expect(gone.map((item) => item.kind).sort()).toEqual(['task_created', 'task_deleted']);
    expect(gone.every((item) => item.ref === null && item.project === null)).toBe(true);
  });

  it('makes one edit of saves to a document within an hour, flagging AI', async () => {
    const [{ id: doc }] = await sql`
      INSERT INTO documents (user_id, title, created_at, content_updated_at, content_source)
      VALUES (${USER}, 'Requirements', '2026-12-05T08:00:00Z', '2026-12-05T10:50:00Z', 'you')
      RETURNING id`;
    for (const [at, source] of [
      ['2026-12-05T10:05:00Z', 'you'],
      ['2026-12-05T10:20:00Z', 'ai'],
      ['2026-12-05T12:00:00Z', 'you'],
    ]) {
      await sql`
        INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
        VALUES (${USER}, ${doc}, 'Requirements', '🔹', '[]', ${source}, ${at})`;
    }
    const { items } = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-05&to=2026-12-06&timeZone=UTC&types=document_created,document_edited'),
    );
    expect(items.map(({ kind, at, ai }) => ({ kind, at, ai }))).toEqual([
      { kind: 'document_edited', at: '2026-12-05T12:00:00.000Z', ai: false },
      { kind: 'document_edited', at: '2026-12-05T10:50:00.000Z', ai: true },
      { kind: 'document_created', at: '2026-12-05T08:00:00.000Z', ai: false },
    ]);
  });

  it('does not count starring or tagging an old document as an edit', async () => {
    // Written before content_updated_at existed: only updated_at moves.
    const [{ id: doc }] = await sql`
      INSERT INTO documents (user_id, title, created_at, updated_at, content_updated_at)
      VALUES (${USER}, 'Old notes', '2026-01-01T08:00:00Z', '2026-12-07T09:00:00Z', NULL)
      RETURNING id`;
    const { items } = await loadTimeline(
      sql,
      USER,
      parsed('from=2026-12-07&to=2026-12-08&timeZone=UTC&types=document_edited'),
    );
    expect(items.map((item) => item.ref)).not.toContain(doc);
  });

  it('answers GET /timeline in the contract shape', async () => {
    const response = await handleTimeline(
      sql,
      USER,
      new URL(`https://search.test/timeline?${AROUND_NOW}`),
    );
    expect(response.status).toBe(200);
    await expectContractResponse('timeline.items', response);
  });
});
