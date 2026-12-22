import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertUser, insertThread, insertMessage } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { fieldValue, matchesRule } from '../../mail-app-ingest/src/rules.js';
import { handleRulePreview } from '../../cookie-web-ai/src/rulePreview.js';
import { previewRule } from '../src/rulePreview.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const condition = { field: 'subject', operator: 'contains', value: 'invoice' };
const draft = {
  action: 'mark_done',
  kind: 'conditions',
  match_type: 'all',
  conditions: [condition],
};
const ai = { action: 'mark_done', kind: 'ai', prompt: 'Billing notices' };
const env = { OPENAI_API_KEY: 'fake' };

/** @param {Response} response */
async function read(response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  return /** @type {any} */ (await response.json());
}

describe.skipIf(!hasTestDatabase())('rule simulator against stored mail', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('rule previews');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [owner, other]) await insertUser(sql, { id });
  });

  async function message(fields = {}, user = owner) {
    return insertMessage(sql, {
      user_id: user,
      thread_id: await insertThread(sql, { user_id: user }),
      subject: 'Invoice',
      screening_status: 'allowed',
      ...fields,
    });
  }

  it('uses the delivery semantics of every field and operator, including literals and multiple recipients', async () => {
    const record = {
      subject: 'Invoice %_Q',
      bodyText: 'Two lines\nInside body',
      fromName: 'Alice',
      fromAddress: 'billing@example.test',
      recipients: { to: [{ name: 'Sam', address: 'sam@test.dev' }, { address: 'pat@test.dev' }] },
    };
    const id = await message({
      subject: record.subject,
      from_name: record.fromName,
      from_address: record.fromAddress,
      body_text: record.bodyText,
      recipients: sql.json(record.recipients),
    });
    await message({ subject: 'Invoice 12Q' });
    for (const field of ['subject', 'body', 'from', 'to']) {
      const text = fieldValue(record, field);
      for (const [operator, value] of [
        ['contains', text.slice(-3)],
        ['equals', text],
        ['starts_with', text.slice(0, 6)],
        ['ends_with', text.slice(-4)],
      ]) {
        const c = { field, operator, value: value.toUpperCase() };
        const result = await read(await previewRule(sql, owner, { ...draft, conditions: [c] }));
        expect(result.matches.some((row) => row.id === id)).toBe(
          matchesRule(record, { matchType: 'all', conditions: [c] }),
        );
      }
    }
    const exact = { ...condition, value: ' %_ ' };
    const otherField = { field: 'from', operator: 'equals', value: record.fromAddress };
    const both = { ...draft, conditions: [exact, otherField] };
    expect((await read(await previewRule(sql, owner, both))).total).toBe(0);
    const any = await read(await previewRule(sql, owner, { ...both, match_type: 'any' }));
    expect(any.total).toBe(1);
    expect(any.matches[0].id).toBe(id);
    expect(JSON.stringify(any)).not.toContain('Inside body');
  });

  it('counts only allowed received mail, including already-done messages, without mutating mail or rules', async () => {
    const open = await message({ is_unread: true });
    const done = await message({ is_archived: true, is_unread: false });
    await message({ is_archived: true, is_unread: true });
    await message({}, other);
    await message({ is_deleted: true });
    await message({ is_sent: true });
    await message({ screening_status: 'held' });
    await message({ screening_status: 'blocked' });
    const spam = await message();
    await sql`INSERT INTO message_ai(message_id,status,spam_verdict) VALUES (${spam},'completed','spam')`;
    const result = await read(await previewRule(sql, owner, draft));
    expect(result).toMatchObject({ total: 3, affected: 2, nextCursor: null });
    expect(result.matches.find((row) => row.id === done).alreadyApplied).toBe(true);
    const [{ id }] =
      await sql`INSERT INTO labels (name,user_id) VALUES ('Bills',${owner}) RETURNING id`;
    await sql`INSERT INTO message_labels (label_id,message_id) VALUES (${id},${open})`;
    const apply = { ...draft, action: 'apply_label', label_id: id };
    const tagged = await read(await previewRule(sql, owner, apply));
    expect(tagged).toMatchObject({ total: 3, affected: 2 });
    expect(tagged.matches.find((row) => row.id === open).alreadyApplied).toBe(true);
    expect((await previewRule(sql, other, apply)).status).toBe(404);
    expect(await sql`SELECT * FROM label_rules`).toHaveLength(0);
    expect(await sql`SELECT * FROM message_labels`).toHaveLength(1);
    expect(await sql`SELECT is_unread,is_archived FROM messages WHERE id=${open}`).toMatchObject([
      { is_unread: true, is_archived: false },
    ]);
  });

  it('pages tied dates with a stable key and rejects malformed criteria and cursors', async () => {
    const ids = [];
    for (let i = 0; i < 21; i++)
      ids.push(await message({ sent_at: '2026-03-01T10:00:00.123456Z' }));
    const first = await read(await previewRule(sql, owner, draft));
    expect(first.total).toBe(21);
    expect(first.matches).toHaveLength(20);
    const second = await read(await previewRule(sql, owner, { ...draft, after: first.nextCursor }));
    expect(second.nextCursor).toBeNull();
    expect([...first.matches, ...second.matches].map((row) => row.id)).toEqual(
      ids.sort().reverse(),
    );
    for (const bad of [
      { after: 'nope' },
      { kind: 'ai' },
      { match_type: 'bad' },
      { conditions: [] },
      { conditions: [{ ...condition, value: '  ' }] },
      { action: 'delete' },
      { action: 'apply_label' },
    ])
      expect((await previewRule(sql, owner, { ...draft, ...bad })).status).toBe(400);
  });

  it('limits AI to each requested batch and accepts only confident matches for this draft', async () => {
    for (let index = 0; index < 6; index++)
      await message({
        subject: 'Bill ' + index,
        body_text: 'X'.repeat(13000),
        sent_at: new Date(2026, 1, 6 - index),
      });
    await message({ subject: 'Private' }, other);
    await message({ subject: 'Hidden', screening_status: 'held' });
    const quota = vi.fn().mockResolvedValue(null);
    const fetchMock = vi.fn(async (_url, init) => {
      const { email, rules } = JSON.parse(JSON.parse(init.body).input[1].content);
      expect(email.subject).toMatch(/^Bill /);
      expect(email.body).toHaveLength(12000);
      expect(rules[0].description).toBe(ai.prompt);
      const confidence = [0.7, 0.69, 1.1, 1, 0, 0.8][Number(email.subject.at(-1))];
      return Response.json({
        output_text: JSON.stringify({
          rules: [
            { id: rules[0].id, confidence },
            { id: 'different', confidence: 1 },
          ],
          labels: [],
          category_id: null,
          spam_score: 0,
        }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const first = await read(await handleRulePreview(sql, owner, ai, env, quota));
    expect(first.checked).toBe(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(quota).toHaveBeenCalledOnce();
    expect(first.matches.map((row) => row.subject)).toEqual(['Bill 0', 'Bill 3']);
    expect(JSON.stringify(first)).not.toContain('XXXXX');
    const second = await read(
      await handleRulePreview(sql, owner, { ...ai, after: first.nextCursor }, env, quota),
    );
    expect(second).toMatchObject({
      checked: 1,
      nextCursor: null,
      matches: [{ subject: 'Bill 5' }],
    });
    expect(await sql`SELECT * FROM messages WHERE is_archived`).toHaveLength(0);
    expect(await sql`SELECT * FROM message_ai`).toHaveLength(0);
  });

  it('avoids AI calls for empty pages, invalid input and denied quota, and reports upstream failures', async () => {
    const quota = vi.fn().mockResolvedValue(null);
    const fetchMock = vi.fn().mockRejectedValue(new Error('private upstream details'));
    vi.stubGlobal('fetch', fetchMock);
    expect((await handleRulePreview(sql, owner, { ...ai, prompt: ' ' }, env, quota)).status).toBe(
      400,
    );
    expect((await read(await handleRulePreview(sql, owner, ai, env, quota))).checked).toBe(0);
    expect(quota).not.toHaveBeenCalled();
    await message();
    const denied = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
    expect((await handleRulePreview(sql, owner, ai, env, denied)).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
    const res = await handleRulePreview(sql, owner, ai, env, quota);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('private upstream details');
    fetchMock.mockResolvedValueOnce(
      Response.json({
        output_text: JSON.stringify({ labels: [], category_id: null, spam_score: 0 }),
      }),
    );
    expect((await handleRulePreview(sql, owner, ai, env, quota)).status).toBe(502);
  });
});
