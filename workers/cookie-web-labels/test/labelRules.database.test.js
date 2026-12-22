import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { createRule, listRules, updateRule } from '../src/labelRules.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const conditions = [{ field: 'subject', operator: 'contains', value: 'invoice' }];

/** @param {Response} response */
async function read(response) {
  return /** @type {any} */ (await response.json());
}

describe.skipIf(!hasTestDatabase())('rule actions through the labels API', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('label rules api');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [owner, other]) await insertUser(sql, { id });
  });

  async function label(name = 'Bills', user = owner, kind = 'user') {
    const [{ id }] = await sql`
      INSERT INTO labels (user_id, name, kind) VALUES (${user}, ${name}, ${kind}) RETURNING id`;
    return id;
  }

  async function category(name = 'Bills', user = owner) {
    const [{ id }] = await sql`
      INSERT INTO email_categories (user_id, name, color)
      VALUES (${user}, ${name}, '#000000') RETURNING id`;
    return id;
  }

  /** @param {string} ruleId */
  function actionRows(ruleId) {
    return sql`
      SELECT type, label_id, category_id, days, expiry_type, task_due, position
      FROM label_rule_actions WHERE rule_id = ${ruleId} ORDER BY position`;
  }

  /** @param {string} ruleId */
  async function ruleRow(ruleId) {
    const [row] = await sql`
      SELECT action, label_id, time_zone FROM label_rules WHERE id = ${ruleId}`;
    return row;
  }

  it('stores every action at its index, the legacy mirror and the time zone as sent', async () => {
    const tag = await label();
    const bills = await category();
    const actions = [
      { type: 'apply_label', label_id: tag },
      { type: 'set_category', category_id: bills },
      { type: 'mark_done' },
      { type: 'create_task', task_due: 'today' },
    ];
    const response = await createRule(sql, owner, {
      actions,
      time_zone: 'Asia/Kolkata',
      conditions,
    });
    expect(response.status).toBe(201);
    const { rule } = await read(response);
    expect(rule).toMatchObject({ actions, time_zone: 'Asia/Kolkata', action: 'mark_done' });
    expect(await ruleRow(rule.id)).toEqual({
      action: 'mark_done',
      label_id: tag,
      time_zone: 'Asia/Kolkata',
    });
    expect(await actionRows(rule.id)).toEqual([
      { ...nulls, type: 'apply_label', label_id: tag, position: 0 },
      { ...nulls, type: 'set_category', category_id: bills, position: 1 },
      { ...nulls, type: 'mark_done', position: 2 },
      { ...nulls, type: 'create_task', task_due: 'today', position: 3 },
    ]);
    const { rules } = await read(await listRules(sql, owner));
    expect(rules).toEqual([{ ...rule, id: rule.id, conditions: [expect.any(Object)] }]);
  });

  it.each([
    [
      'another user’s label',
      async () => ({ type: 'apply_label', label_id: await label('X', other) }),
    ],
    [
      'a system label',
      async () => ({ type: 'apply_label', label_id: await label('Paper Trail', owner, 'system') }),
    ],
    [
      'another user’s category',
      async () => ({ type: 'set_category', category_id: await category('X', other) }),
    ],
    [
      'a label that does not exist',
      async () => ({ type: 'apply_label', label_id: crypto.randomUUID() }),
    ],
  ])('refuses %s and writes nothing', async (_name, makeAction) => {
    const response = await createRule(sql, owner, {
      actions: [{ type: 'star' }, await makeAction()],
      conditions,
    });
    expect(response.status).toBe(400);
    expect(await read(response)).toEqual({ error: 'Unknown label or category' });
    expect(await sql`SELECT 1 FROM label_rules WHERE user_id = ${owner}`).toHaveLength(0);
  });

  it('a PATCH with actions replaces them all; one without keeps them', async () => {
    const first = await label('First');
    const second = await label('Second');
    const { rule } = await read(
      await createRule(sql, owner, {
        actions: [
          { type: 'apply_label', label_id: first },
          { type: 'star' },
          { type: 'send_push' },
        ],
        time_zone: 'Europe/London',
        conditions,
      }),
    );

    const replaced = await updateRule(sql, owner, {
      id: rule.id,
      actions: [
        { type: 'snooze', days: 3 },
        { type: 'apply_label', label_id: second },
      ],
    });
    expect(replaced.status).toBe(200);
    expect((await read(replaced)).rule).toMatchObject({
      actions: [
        { type: 'snooze', days: 3 },
        { type: 'apply_label', label_id: second },
      ],
      action: 'apply_label',
      label_id: second,
      time_zone: 'Europe/London',
    });
    expect(await actionRows(rule.id)).toEqual([
      { ...nulls, type: 'snooze', days: 3, position: 0 },
      { ...nulls, type: 'apply_label', label_id: second, position: 1 },
    ]);

    const renamed = await updateRule(sql, owner, {
      id: rule.id,
      name: 'Renamed',
      time_zone: 'America/New_York',
    });
    expect((await read(renamed)).rule).toMatchObject({
      name: 'Renamed',
      time_zone: 'America/New_York',
      actions: [
        { type: 'snooze', days: 3 },
        { type: 'apply_label', label_id: second },
      ],
    });
    expect(await actionRows(rule.id)).toHaveLength(2);
    expect(await ruleRow(rule.id)).toMatchObject({ action: 'apply_label', label_id: second });
  });

  it('a refused PATCH leaves the stored actions alone', async () => {
    const tag = await label();
    const { rule } = await read(
      await createRule(sql, owner, {
        actions: [{ type: 'apply_label', label_id: tag }],
        conditions,
      }),
    );
    const response = await updateRule(sql, owner, {
      id: rule.id,
      actions: [{ type: 'set_category', category_id: await category('X', other) }],
    });
    expect(response.status).toBe(400);
    expect(await actionRows(rule.id)).toEqual([
      { ...nulls, type: 'apply_label', label_id: tag, position: 0 },
    ]);
  });

  it('an old client’s action/label_id body becomes one action, on create and on PATCH', async () => {
    const tag = await label();
    const { rule } = await read(
      await createRule(sql, owner, { action: 'apply_label', label_id: tag, conditions }),
    );
    expect(await actionRows(rule.id)).toEqual([
      { ...nulls, type: 'apply_label', label_id: tag, position: 0 },
    ]);
    expect(await ruleRow(rule.id)).toEqual({
      action: 'apply_label',
      label_id: tag,
      time_zone: 'UTC',
    });

    await updateRule(sql, owner, { id: rule.id, action: 'mark_done' });
    expect(await actionRows(rule.id)).toEqual([{ ...nulls, type: 'mark_done', position: 0 }]);
    expect(await ruleRow(rule.id)).toMatchObject({ action: 'mark_done', label_id: null });
  });

  it('lists a rule with no action rows by its legacy columns', async () => {
    const tag = await label();
    await sql`
      INSERT INTO label_rules (user_id, label_id, action) VALUES (${owner}, ${tag}, 'apply_label')`;
    const { rules } = await read(await listRules(sql, owner));
    expect(rules[0]).toMatchObject({
      time_zone: 'UTC',
      actions: [{ type: 'apply_label', label_id: tag }],
    });
  });

  it('lists only the caller’s rules and actions', async () => {
    const mine = await label('Mine');
    const theirs = await label('Theirs', other);
    await createRule(sql, owner, {
      actions: [{ type: 'apply_label', label_id: mine }],
      conditions,
    });
    await createRule(sql, other, {
      actions: [{ type: 'apply_label', label_id: theirs }],
      conditions,
    });
    const { rules } = await read(await listRules(sql, owner));
    expect(rules.map((/** @type {any} */ rule) => rule.actions)).toEqual([
      [{ type: 'apply_label', label_id: mine }],
    ]);
  });
});

const nulls = {
  label_id: null,
  category_id: null,
  days: null,
  expiry_type: null,
  task_due: null,
};
