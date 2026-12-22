import { describe, expect, test } from 'vitest';
import {
  createRule,
  deleteRule,
  listRules,
  MAX_AI_RULES_PER_USER,
  updateRule,
} from '../src/labelRules.js';
import { createMockSql } from './helpers.js';

const RULE_ID = '22222222-2222-2222-2222-222222222222';
const LABEL_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_LABEL_ID = '33333333-3333-3333-3333-333333333333';
const CATEGORY_ID = '44444444-4444-4444-4444-444444444444';
const USER_ID = '99999999-9999-4999-8999-999999999999';

const CONDITIONS = [{ field: 'subject', operator: 'contains', value: 'invoice' }];
const TAG_STAR_PUSH = [
  { type: 'apply_label', label_id: LABEL_ID },
  { type: 'star' },
  { type: 'send_push' },
];

/** @param {any} sql @param {string} fragment */
const callWith = (sql, fragment) =>
  sql.calls.find((/** @type {any} */ call) => call.text.includes(fragment));
/** @param {any} sql @param {string} fragment */
const called = (sql, fragment) => Boolean(callWith(sql, fragment));

/** The values of the json_to_recordset rows an INSERT was given. */
/** @param {any} sql @param {string} table */
const insertedRows = (sql, table) =>
  callWith(sql, `INSERT INTO ${table}`).values.find((/** @type {any} */ v) => Array.isArray(v));

describe('listRules', () => {
  test('groups joined condition rows under their rule', async () => {
    const sql = createMockSql([
      [
        {
          id: RULE_ID,
          name: 'Invoices',
          label_id: LABEL_ID,
          action: 'apply_label',
          match_type: 'all',
          enabled: true,
          condition_id: 'c1',
          field: 'subject',
          operator: 'contains',
          value: 'invoice',
          position: 0,
        },
        {
          id: RULE_ID,
          name: 'Invoices',
          label_id: LABEL_ID,
          action: 'apply_label',
          match_type: 'all',
          enabled: true,
          condition_id: 'c2',
          field: 'from',
          operator: 'contains',
          value: 'billing',
          position: 1,
        },
      ],
    ]);
    const response = await listRules(sql, USER_ID);
    expect(response.status).toBe(200);
    const { rules } = await response.json();
    expect(rules).toHaveLength(1);
    expect(rules[0].conditions).toHaveLength(2);
  });

  test('list includes actions and time_zone', async () => {
    const sql = createMockSql([
      [
        {
          id: RULE_ID,
          name: 'Invoices',
          label_id: LABEL_ID,
          action: 'apply_label',
          match_type: 'all',
          enabled: true,
          time_zone: 'Europe/London',
          condition_id: 'c1',
          field: 'subject',
          operator: 'contains',
          value: 'invoice',
          position: 0,
        },
      ],
      [
        {
          rule_id: RULE_ID,
          type: 'apply_label',
          label_id: LABEL_ID,
          category_id: null,
          days: null,
          expiry_type: null,
          task_due: null,
        },
        {
          rule_id: RULE_ID,
          type: 'snooze',
          label_id: null,
          category_id: null,
          days: 3,
          expiry_type: null,
          task_due: null,
        },
        {
          rule_id: RULE_ID,
          type: 'create_task',
          label_id: null,
          category_id: null,
          days: null,
          expiry_type: null,
          task_due: 'today',
        },
      ],
    ]);
    const { rules } = await (await listRules(sql, USER_ID)).json();
    expect(rules[0]).toMatchObject({
      time_zone: 'Europe/London',
      action: 'apply_label',
      label_id: LABEL_ID,
      actions: [
        { type: 'apply_label', label_id: LABEL_ID },
        { type: 'snooze', days: 3 },
        { type: 'create_task', task_due: 'today' },
      ],
    });
    expect(Object.keys(rules[0].actions[1])).toEqual(['type', 'days']);
    expect(sql.calls[1].text).toMatch(/label_rule_actions[\s\S]*ORDER BY[\s\S]*position/);
    expect(sql.calls[1].values).toContain(USER_ID);
  });

  test('a rule with no action rows shows its legacy columns as actions', async () => {
    const sql = createMockSql([
      [
        {
          id: RULE_ID,
          name: 'Old',
          label_id: LABEL_ID,
          action: 'mark_done',
          match_type: 'all',
          enabled: true,
          time_zone: 'UTC',
          condition_id: null,
        },
      ],
      [],
    ]);
    const { rules } = await (await listRules(sql, USER_ID)).json();
    expect(rules[0].actions).toEqual([
      { type: 'apply_label', label_id: LABEL_ID },
      { type: 'mark_done' },
    ]);
  });

  test('returns an empty list when there are no rules', async () => {
    const sql = createMockSql([[]]);
    const response = await listRules(sql, USER_ID);
    expect(await response.json()).toEqual({ rules: [] });
  });
});

describe('createRule', () => {
  test('creates an apply_label rule and its conditions', async () => {
    // Lock, label ownership, rule insert, conditions, actions.
    const sql = createMockSql([
      [],
      [{ id: LABEL_ID }],
      [
        {
          id: RULE_ID,
          name: 'Invoices',
          label_id: LABEL_ID,
          action: 'apply_label',
          match_type: 'all',
          enabled: true,
          time_zone: 'UTC',
        },
      ],
      [],
      [],
    ]);
    const response = await createRule(sql, USER_ID, {
      name: 'Invoices',
      action: 'apply_label',
      label_id: LABEL_ID,
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    const { rule } = await response.json();
    expect(rule.conditions).toEqual([{ ...CONDITIONS[0], position: 0 }]);
  });

  test('create with tag+star+push returns actions', async () => {
    const sql = createMockSql([
      [],
      [{ id: LABEL_ID }],
      [
        {
          id: RULE_ID,
          name: 'Bills',
          label_id: LABEL_ID,
          action: 'apply_label',
          kind: 'conditions',
          prompt: null,
          match_type: 'all',
          enabled: true,
          time_zone: 'Asia/Kolkata',
        },
      ],
      [],
      [],
    ]);
    const response = await createRule(sql, USER_ID, {
      name: 'Bills',
      actions: TAG_STAR_PUSH,
      time_zone: 'Asia/Kolkata',
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    const { rule } = await response.json();
    expect(rule).toMatchObject({
      action: 'apply_label',
      label_id: LABEL_ID,
      time_zone: 'Asia/Kolkata',
      actions: TAG_STAR_PUSH,
    });
    // Everything is written in one transaction, under the per-user lock, with
    // the label's ownership checked before the rule goes in.
    expect(sql.begin).toHaveBeenCalledOnce();
    expect(sql.calls[0].text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.calls[1].text).toMatch(/FROM labels[\s\S]*kind = 'user'[\s\S]*FOR KEY SHARE/);
    expect(sql.calls[1].values).toEqual(expect.arrayContaining([USER_ID, [LABEL_ID]]));
    const insert = callWith(sql, 'INSERT INTO label_rules');
    // Stored as sent: Intl would resolve this to Asia/Calcutta.
    expect(insert.values).toEqual(
      expect.arrayContaining(['Asia/Kolkata', 'apply_label', LABEL_ID]),
    );
    expect(insertedRows(sql, 'label_rule_actions')).toEqual([
      { type: 'apply_label', label_id: LABEL_ID, position: 0 },
      { type: 'star', position: 1 },
      { type: 'send_push', position: 2 },
    ]);
  });

  test('mirrors mark_done into the legacy columns, with the first label', async () => {
    const sql = createMockSql([[], [{ id: LABEL_ID }, { id: OTHER_LABEL_ID }], [{ id: RULE_ID }]]);
    const response = await createRule(sql, USER_ID, {
      actions: [
        { type: 'apply_label', label_id: LABEL_ID },
        { type: 'mark_done' },
        { type: 'apply_label', label_id: OTHER_LABEL_ID },
      ],
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    const insert = callWith(sql, 'INSERT INTO label_rules');
    expect(insert.values).toEqual(expect.arrayContaining(['mark_done', LABEL_ID, 'UTC']));
  });

  test('a rule with no label mirrors a NULL label_id', async () => {
    const sql = createMockSql([[], [{ id: RULE_ID }]]);
    const response = await createRule(sql, USER_ID, {
      actions: [{ type: 'star' }],
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    expect(called(sql, 'FROM labels')).toBe(false);
    const insert = callWith(sql, 'INSERT INTO label_rules');
    expect(insert.values).toEqual(expect.arrayContaining(['apply_label', null]));
  });

  test('legacy body creates one action', async () => {
    const sql = createMockSql([
      [],
      [{ id: LABEL_ID }],
      [{ id: RULE_ID, label_id: LABEL_ID, action: 'apply_label', time_zone: 'UTC' }],
    ]);
    const response = await createRule(sql, USER_ID, {
      action: 'apply_label',
      label_id: LABEL_ID,
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    const { rule } = await response.json();
    expect(rule.actions).toEqual([{ type: 'apply_label', label_id: LABEL_ID }]);
    expect(insertedRows(sql, 'label_rule_actions')).toEqual([
      { type: 'apply_label', label_id: LABEL_ID, position: 0 },
    ]);
  });

  test('creates a legacy mark_done rule with no label', async () => {
    const sql = createMockSql([
      [],
      [
        {
          id: RULE_ID,
          name: null,
          label_id: null,
          action: 'mark_done',
          match_type: 'any',
          enabled: true,
        },
      ],
    ]);
    const response = await createRule(sql, USER_ID, {
      action: 'mark_done',
      match_type: 'any',
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(201);
    expect((await response.json()).rule.actions).toEqual([{ type: 'mark_done' }]);
  });

  test("rejects another user's category", async () => {
    // The category lookup, scoped to the caller, finds nothing.
    const sql = createMockSql([[], []]);
    const response = await createRule(sql, USER_ID, {
      actions: [{ type: 'set_category', category_id: CATEGORY_ID }],
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown label or category' });
    expect(sql.calls[1].text).toMatch(/FROM email_categories/);
    expect(sql.calls[1].values).toEqual(expect.arrayContaining([USER_ID, [CATEGORY_ID]]));
    expect(called(sql, 'INSERT INTO')).toBe(false);
  });

  test("rejects a label that is not one of the caller's user labels", async () => {
    // Only one of the two labels is found.
    const sql = createMockSql([[], [{ id: LABEL_ID }]]);
    const response = await createRule(sql, USER_ID, {
      actions: [
        { type: 'apply_label', label_id: LABEL_ID },
        { type: 'apply_label', label_id: OTHER_LABEL_ID },
      ],
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown label or category' });
    expect(called(sql, 'INSERT INTO')).toBe(false);
  });

  test('a legacy body with an unknown label gets the same 400', async () => {
    const sql = createMockSql([[], []]);
    const response = await createRule(sql, USER_ID, {
      action: 'apply_label',
      label_id: LABEL_ID,
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown label or category' });
  });

  test('rejects forbidden pair', async () => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, {
      actions: [{ type: 'mark_done' }, { type: 'snooze', days: 2 }],
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Those actions cannot be combined' });
    expect(sql).not.toHaveBeenCalled();
  });

  test.each([
    ['no actions', []],
    ['eleven actions', Array.from({ length: 11 }, () => ({ type: 'star' }))],
    ['an unknown type', [{ type: 'forward' }]],
    ['snooze days out of range', [{ type: 'snooze', days: 31 }]],
    ['a non-array', { type: 'star' }],
  ])('rejects %s as invalid actions', async (_name, actions) => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, { actions, conditions: CONDITIONS });
    expect(response.status).toBe(400);
    expect((await response.json()).error).not.toBe('Those actions cannot be combined');
    expect(sql).not.toHaveBeenCalled();
  });

  test.each([
    ['an unknown zone', 'Mars/Olympus'],
    ['an offset', '+05:30'],
    ['a negative offset', '-08:00'],
    ['an empty string', ''],
    ['a number', 5],
    ['null', null],
  ])('rejects bad time zone: %s', async (_name, timeZone) => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, {
      actions: [{ type: 'star' }],
      time_zone: timeZone,
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test('creates an AI rule from a prompt, with no condition rows', async () => {
    // The per-user lock and AI-rule count, the label check, then the insert.
    const sql = createMockSql([
      [],
      [{ count: 0 }],
      [{ id: LABEL_ID }],
      [
        {
          id: RULE_ID,
          name: 'Receipts',
          label_id: LABEL_ID,
          action: 'apply_label',
          kind: 'ai',
          prompt: 'Receipts and order confirmations from online shops',
          match_type: 'all',
          enabled: true,
        },
      ],
    ]);
    const response = await createRule(sql, USER_ID, {
      name: 'Receipts',
      kind: 'ai',
      prompt: '  Receipts and order confirmations from online shops ',
      action: 'apply_label',
      label_id: LABEL_ID,
    });
    expect(response.status).toBe(201);
    const { rule } = await response.json();
    expect(rule).toMatchObject({ kind: 'ai', conditions: [] });
    const insert = callWith(sql, 'INSERT INTO label_rules');
    expect(insert.values).toContain('Receipts and order confirmations from online shops');
    expect(called(sql, 'INSERT INTO label_rule_conditions')).toBe(false);
  });

  test('refuses an AI rule once the per-user cap is reached, counted under a lock', async () => {
    const sql = createMockSql([[], [{ count: MAX_AI_RULES_PER_USER }]]);
    const response = await createRule(sql, USER_ID, {
      kind: 'ai',
      prompt: 'Receipts',
      action: 'apply_label',
      label_id: LABEL_ID,
    });
    expect(response.status).toBe(429);
    expect((await response.json()).error).toMatch(/at most 25 AI rules/);
    expect(sql.calls[0].text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.calls[1].text).toMatch(/r\.kind = 'ai'/);
    expect(called(sql, 'INSERT INTO label_rules')).toBe(false);
  });

  test('does not count AI rules for a conditions rule', async () => {
    const sql = createMockSql([[], [{ id: RULE_ID, action: 'mark_done' }]]);
    await createRule(sql, USER_ID, { action: 'mark_done', conditions: CONDITIONS });
    expect(called(sql, "r.kind = 'ai'")).toBe(false);
  });

  test.each([
    ['an AI rule without a prompt', { kind: 'ai', action: 'apply_label', label_id: LABEL_ID }],
    [
      'an AI rule that also carries conditions',
      {
        kind: 'ai',
        prompt: 'Receipts',
        action: 'apply_label',
        label_id: LABEL_ID,
        conditions: CONDITIONS,
      },
    ],
    [
      'a conditions rule that also carries a prompt',
      { prompt: 'Receipts', action: 'apply_label', label_id: LABEL_ID, conditions: CONDITIONS },
    ],
    [
      'an unknown kind',
      { kind: 'regex', prompt: 'Receipts', action: 'apply_label', label_id: LABEL_ID },
    ],
  ])('rejects %s before querying the database', async (_name, body) => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, body);
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test('rejects apply_label with no label_id before querying the database', async () => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, {
      action: 'apply_label',
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test('rejects mark_done that also sets a label_id', async () => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, {
      action: 'mark_done',
      label_id: LABEL_ID,
      conditions: CONDITIONS,
    });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test.each([
    [[]],
    [Array.from({ length: 11 }, () => CONDITIONS[0])],
    [[{ field: 'unknown', operator: 'contains', value: 'x' }]],
    [[{ field: 'subject', operator: 'contains', value: '' }]],
  ])('rejects invalid conditions: %o', async (conditions) => {
    const sql = createMockSql();
    const response = await createRule(sql, USER_ID, {
      action: 'apply_label',
      label_id: LABEL_ID,
      conditions,
    });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});

/** A stored conditions rule, as updateRule's first read returns it. */
const stored = {
  name: 'Rule',
  label_id: LABEL_ID,
  action: 'apply_label',
  kind: 'conditions',
  prompt: null,
  match_type: 'all',
  enabled: true,
  time_zone: 'Europe/London',
};

describe('updateRule', () => {
  test('renames a rule', async () => {
    // Read, update, then the stored conditions and actions.
    const sql = createMockSql([
      [stored],
      [{ ...stored, id: RULE_ID, name: 'New' }],
      [],
      [{ type: 'apply_label', label_id: LABEL_ID }],
    ]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, name: 'New' });
    expect(response.status).toBe(200);
    expect((await response.json()).rule.name).toBe('New');
  });

  test('patch without actions keeps them', async () => {
    const sql = createMockSql([
      [stored],
      [{ ...stored, id: RULE_ID, name: 'New' }],
      [],
      [
        { type: 'apply_label', label_id: LABEL_ID, category_id: null, days: null },
        { type: 'star', label_id: null, category_id: null, days: null },
      ],
    ]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, name: 'New' });
    expect(response.status).toBe(200);
    expect((await response.json()).rule).toMatchObject({
      time_zone: 'Europe/London',
      actions: [{ type: 'apply_label', label_id: LABEL_ID }, { type: 'star' }],
    });
    expect(called(sql, 'DELETE FROM label_rule_actions')).toBe(false);
    expect(called(sql, 'INSERT INTO label_rule_actions')).toBe(false);
    expect(called(sql, 'pg_advisory_xact_lock')).toBe(false);
    // The legacy columns and the time zone are left as stored.
    const update = callWith(sql, 'UPDATE label_rules');
    expect(update.text).toMatch(/r\.time_zone/);
    expect(update.text).toMatch(/r\.label_id/);
  });

  test('patch replaces actions', async () => {
    // Read, lock, category check, update, delete + insert actions, conditions.
    const sql = createMockSql([
      [stored],
      [],
      [{ id: CATEGORY_ID }],
      [{ ...stored, id: RULE_ID, label_id: null, action: 'mark_done', time_zone: 'Asia/Tokyo' }],
      [],
      [],
      [],
    ]);
    const actions = [
      { type: 'mark_done' },
      { type: 'set_category', category_id: CATEGORY_ID },
      { type: 'set_expiry', expiry_type: 'promotion' },
    ];
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      actions,
      time_zone: 'Asia/Tokyo',
    });
    expect(response.status).toBe(200);
    const { rule } = await response.json();
    expect(rule).toMatchObject({ actions, time_zone: 'Asia/Tokyo', action: 'mark_done' });
    expect(sql.begin).toHaveBeenCalledOnce();
    expect(sql.calls[1].text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.calls[2].text).toMatch(/FROM email_categories/);
    const update = callWith(sql, 'UPDATE label_rules');
    expect(update.values).toEqual(expect.arrayContaining(['mark_done', null, 'Asia/Tokyo']));
    const deleteIndex = sql.calls.findIndex((/** @type {any} */ call) =>
      call.text.includes('DELETE FROM label_rule_actions'),
    );
    const insertIndex = sql.calls.findIndex((/** @type {any} */ call) =>
      call.text.includes('INSERT INTO label_rule_actions'),
    );
    expect(deleteIndex).toBeGreaterThan(0);
    expect(insertIndex).toBeGreaterThan(deleteIndex);
    expect(insertedRows(sql, 'label_rule_actions')).toEqual([
      { type: 'mark_done', position: 0 },
      { type: 'set_category', category_id: CATEGORY_ID, position: 1 },
      { type: 'set_expiry', expiry_type: 'promotion', position: 2 },
    ]);
  });

  test('patch with an unknown label writes nothing', async () => {
    const sql = createMockSql([[stored], [], []]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      actions: [{ type: 'apply_label', label_id: OTHER_LABEL_ID }],
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown label or category' });
    expect(called(sql, 'UPDATE label_rules')).toBe(false);
    expect(called(sql, 'label_rule_actions')).toBe(false);
  });

  test('patch rejects forbidden pair before querying the database', async () => {
    const sql = createMockSql();
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      actions: [{ type: 'star' }, { type: 'set_expiry', expiry_type: 'code' }],
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Those actions cannot be combined' });
    expect(sql).not.toHaveBeenCalled();
  });

  test('patch rejects bad time zone', async () => {
    const sql = createMockSql();
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, time_zone: '+01:00' });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test('patch with only a time zone updates it and keeps the actions', async () => {
    const sql = createMockSql([
      [stored],
      [{ ...stored, id: RULE_ID, time_zone: 'America/New_York' }],
      [],
      [],
    ]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      time_zone: 'America/New_York',
    });
    expect(response.status).toBe(200);
    const update = callWith(sql, 'UPDATE label_rules');
    expect(update.values).toContain('America/New_York');
    expect(called(sql, 'DELETE FROM label_rule_actions')).toBe(false);
    // No action rows: the legacy columns stand in.
    expect((await response.json()).rule.actions).toEqual([
      { type: 'apply_label', label_id: LABEL_ID },
    ]);
  });

  test('switching to mark_done through the legacy body replaces the actions', async () => {
    const sql = createMockSql([
      [stored],
      [],
      [{ ...stored, id: RULE_ID, label_id: null, action: 'mark_done' }],
      [],
      [],
      [],
    ]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, action: 'mark_done' });
    expect(response.status).toBe(200);
    const { rule } = await response.json();
    expect(rule.label_id).toBeNull();
    expect(rule.actions).toEqual([{ type: 'mark_done' }]);
    expect(insertedRows(sql, 'label_rule_actions')).toEqual([{ type: 'mark_done', position: 0 }]);
  });

  test('a legacy label change checks the label and replaces the actions', async () => {
    const sql = createMockSql([
      [stored],
      [],
      [{ id: OTHER_LABEL_ID }],
      [{ ...stored, id: RULE_ID, label_id: OTHER_LABEL_ID }],
      [],
      [],
      [],
    ]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, label_id: OTHER_LABEL_ID });
    expect(response.status).toBe(200);
    expect((await response.json()).rule.actions).toEqual([
      { type: 'apply_label', label_id: OTHER_LABEL_ID },
    ]);
  });

  test('rejects mark_done combined with a label_id change', async () => {
    const sql = createMockSql([[{ ...stored, label_id: null, action: 'mark_done' }]]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, label_id: LABEL_ID });
    expect(response.status).toBe(400);
  });

  test('replaces conditions inside a transaction when conditions are included', async () => {
    const sql = createMockSql([[stored], [{ ...stored, id: RULE_ID }], [], [], []]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, conditions: CONDITIONS });
    expect(response.status).toBe(200);
    expect(sql.begin).toHaveBeenCalledOnce();
    const { rule } = await response.json();
    expect(rule.conditions).toEqual([{ ...CONDITIONS[0], position: 0 }]);
  });

  test('switching a conditions rule to AI stores the prompt and clears its conditions', async () => {
    const sql = createMockSql([
      [{ ...stored, name: 'Invoices' }],
      // The per-user lock, the rule's kind re-read under it, then the AI-rule
      // count, since this adds an AI rule.
      [],
      [{ kind: 'conditions' }],
      [{ count: 0 }],
      [{ ...stored, id: RULE_ID, kind: 'ai', prompt: 'Invoices and bills' }],
      [],
      [],
    ]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      kind: 'ai',
      prompt: 'Invoices and bills',
    });
    expect(response.status).toBe(200);
    const { rule } = await response.json();
    expect(rule).toMatchObject({ kind: 'ai', prompt: 'Invoices and bills', conditions: [] });
    expect(called(sql, 'DELETE FROM label_rule_conditions')).toBe(true);
    expect(called(sql, 'INSERT INTO label_rule_conditions')).toBe(false);
  });

  test('refuses switching a conditions rule to AI once the AI-rule cap is reached', async () => {
    const sql = createMockSql([
      [stored],
      [],
      [{ kind: 'conditions' }],
      [{ count: MAX_AI_RULES_PER_USER }],
    ]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      kind: 'ai',
      prompt: 'Invoices and bills',
    });
    expect(response.status).toBe(429);
    expect(called(sql, 'UPDATE label_rules')).toBe(false);
  });

  test('checks the AI-rule cap against the kind read under the lock, not the earlier read', async () => {
    const sql = createMockSql([
      [stored],
      [],
      // A concurrent update already made this rule an AI rule, so switching
      // it again takes no new slot, even with the user at the cap.
      [{ kind: 'ai' }],
      [{ ...stored, id: RULE_ID, kind: 'ai', prompt: 'Invoices and bills' }],
      [],
      [],
    ]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      kind: 'ai',
      prompt: 'Invoices and bills',
    });
    expect(response.status).toBe(200);
    expect(sql.calls[1].text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.calls[2].text).toMatch(/FOR UPDATE/);
    expect(called(sql, "r.kind = 'ai'")).toBe(false);
  });

  test('editing the prompt of a rule that was switched to conditions meanwhile counts it', async () => {
    const sql = createMockSql([
      [{ ...stored, kind: 'ai', prompt: 'Invoices' }],
      [],
      // A concurrent update switched it to conditions and a create took the
      // freed slot, so this edit would make a 26th AI rule.
      [{ kind: 'conditions' }],
      [{ count: MAX_AI_RULES_PER_USER }],
    ]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, prompt: 'Invoices and bills' });
    expect(response.status).toBe(429);
    expect(called(sql, 'UPDATE label_rules')).toBe(false);
  });

  test('switching an AI rule back to conditions requires conditions', async () => {
    const sql = createMockSql([[{ ...stored, kind: 'ai', prompt: 'Invoices and bills' }]]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, kind: 'conditions' });
    expect(response.status).toBe(400);
    expect(sql.begin).not.toHaveBeenCalled();
  });

  test('returns 404 when the rule is not found or not user-owned', async () => {
    const sql = createMockSql([[]]);
    const response = await updateRule(sql, USER_ID, { id: RULE_ID, name: 'New' });
    expect(response.status).toBe(404);
  });

  test('returns 404 when the rule goes before the update lands, writing no actions', async () => {
    const sql = createMockSql([[stored], [], [], []]);
    const response = await updateRule(sql, USER_ID, {
      id: RULE_ID,
      actions: [{ type: 'star' }],
    });
    expect(response.status).toBe(404);
    expect(called(sql, 'INSERT INTO label_rule_actions')).toBe(false);
  });

  test('rejects a missing id or no fields to update, without querying the database', async () => {
    const sql = createMockSql();
    expect((await updateRule(sql, USER_ID, { name: 'New' })).status).toBe(400);
    expect((await updateRule(sql, USER_ID, { id: RULE_ID })).status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('deleteRule', () => {
  test('deletes a user-owned rule', async () => {
    const sql = createMockSql([[{ id: RULE_ID }]]);
    const response = await deleteRule(sql, USER_ID, { id: RULE_ID });
    expect(response.status).toBe(200);
  });

  test('returns 404 when nothing was deleted', async () => {
    const sql = createMockSql([[]]);
    const response = await deleteRule(sql, USER_ID, { id: RULE_ID });
    expect(response.status).toBe(404);
  });
});
