import { describe, expect, it } from 'vitest';
import {
  RULE_ACTION_TYPES,
  actionsFromLegacy,
  legacyRuleColumns,
  mergeRulePlans,
  normalizeRuleActions,
} from './ruleActions.js';

const L1 = '11111111-1111-4111-8111-111111111111';
const L2 = '22222222-2222-4222-8222-222222222222';
const C1 = '33333333-3333-4333-8333-333333333333';
const C2 = '44444444-4444-4444-8444-444444444444';

describe('normalizeRuleActions', () => {
  it('lists the action types in order', () => {
    expect(RULE_ACTION_TYPES).toEqual([
      'apply_label',
      'mark_done',
      'star',
      'set_category',
      'snooze',
      'set_expiry',
      'create_task',
      'send_push',
    ]);
  });

  it('accepts tag+star+push', () => {
    const input = [{ type: 'apply_label', label_id: L1 }, { type: 'star' }, { type: 'send_push' }];
    expect(normalizeRuleActions(input)).toEqual(input);
  });

  it('accepts every parameter type', () => {
    const input = [
      { type: 'set_category', category_id: C1 },
      { type: 'snooze', days: 30 },
      { type: 'create_task', task_due: 'today' },
    ];
    expect(normalizeRuleActions(input)).toEqual(input);
    const expiry = [{ type: 'set_expiry', expiry_type: 'promotion' }];
    expect(normalizeRuleActions(expiry)).toEqual(expiry);
  });

  it.each([
    ['mark_done', 'snooze'],
    ['mark_done', 'send_push'],
    ['snooze', 'send_push'],
    ['star', 'set_expiry'],
    ['snooze', 'set_expiry'],
  ])('rejects forbidden pair %s + %s', (a, b) => {
    const make = (type) => {
      if (type === 'snooze') return { type, days: 1 };
      if (type === 'set_expiry') return { type, expiry_type: 'code' };
      return { type };
    };
    expect(normalizeRuleActions([make(a), make(b)])).toBeNull();
    expect(normalizeRuleActions([make(b), make(a)])).toBeNull();
  });

  it('rejects a duplicate label and allows several different labels', () => {
    expect(
      normalizeRuleActions([
        { type: 'apply_label', label_id: L1 },
        { type: 'apply_label', label_id: L1 },
      ]),
    ).toBeNull();
    expect(
      normalizeRuleActions([
        { type: 'apply_label', label_id: L1 },
        { type: 'apply_label', label_id: L2 },
      ]),
    ).toHaveLength(2);
  });

  it('rejects two categories and other repeated singletons', () => {
    expect(
      normalizeRuleActions([
        { type: 'set_category', category_id: C1 },
        { type: 'set_category', category_id: C2 },
      ]),
    ).toBeNull();
    expect(normalizeRuleActions([{ type: 'star' }, { type: 'star' }])).toBeNull();
    expect(
      normalizeRuleActions([
        { type: 'create_task', task_due: 'none' },
        { type: 'create_task', task_due: 'today' },
      ]),
    ).toBeNull();
  });

  it('rejects 11 actions and accepts 10', () => {
    const labels = (n) =>
      Array.from({ length: n }, (_, i) => ({
        type: 'apply_label',
        label_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      }));
    expect(normalizeRuleActions(labels(11))).toBeNull();
    expect(normalizeRuleActions(labels(10))).toHaveLength(10);
  });

  it('rejects [] and non-arrays', () => {
    expect(normalizeRuleActions([])).toBeNull();
    for (const bad of [null, undefined, 'star', {}, 5]) {
      expect(normalizeRuleActions(bad)).toBeNull();
    }
  });

  it.each([0, 31, 2.5, '3', null, undefined, NaN])('rejects snooze days %s', (days) => {
    expect(normalizeRuleActions([{ type: 'snooze', days }])).toBeNull();
  });

  it('accepts snooze days at the bounds', () => {
    expect(normalizeRuleActions([{ type: 'snooze', days: 1 }])).toHaveLength(1);
    expect(normalizeRuleActions([{ type: 'snooze', days: 30 }])).toHaveLength(1);
  });

  it('rejects bad ids, enums, types and items', () => {
    expect(normalizeRuleActions([{ type: 'apply_label', label_id: 'nope' }])).toBeNull();
    expect(normalizeRuleActions([{ type: 'apply_label' }])).toBeNull();
    expect(normalizeRuleActions([{ type: 'set_category', category_id: 'x' }])).toBeNull();
    expect(normalizeRuleActions([{ type: 'set_expiry', expiry_type: 'soon' }])).toBeNull();
    expect(normalizeRuleActions([{ type: 'create_task', task_due: 'tomorrow' }])).toBeNull();
    expect(normalizeRuleActions([{ type: 'archive' }])).toBeNull();
    expect(normalizeRuleActions([null])).toBeNull();
    expect(normalizeRuleActions(['star'])).toBeNull();
  });

  it('strips unrelated keys and returns fresh objects', () => {
    const input = [{ type: 'star', label_id: 'x', id: 'abc' }];
    const out = normalizeRuleActions(input);
    expect(out).toEqual([{ type: 'star' }]);
    expect(out?.[0]).not.toBe(input[0]);
    expect(input[0].label_id).toBe('x');
  });
});

describe('legacy mirror', () => {
  it('prefers mark_done and the first tag', () => {
    expect(
      legacyRuleColumns([
        { type: 'star' },
        { type: 'apply_label', label_id: L2 },
        { type: 'mark_done' },
        { type: 'apply_label', label_id: L1 },
      ]),
    ).toEqual({ action: 'mark_done', label_id: L2 });
  });

  it('defaults to apply_label with no label', () => {
    expect(legacyRuleColumns([{ type: 'star' }])).toEqual({
      action: 'apply_label',
      label_id: null,
    });
  });

  it('converts legacy columns to actions', () => {
    expect(actionsFromLegacy('apply_label', L1)).toEqual([{ type: 'apply_label', label_id: L1 }]);
    expect(actionsFromLegacy('apply_label', null)).toEqual([]);
    expect(actionsFromLegacy('mark_done', null)).toEqual([{ type: 'mark_done' }]);
    expect(actionsFromLegacy('mark_done', L1)).toEqual([
      { type: 'apply_label', label_id: L1 },
      { type: 'mark_done' },
    ]);
    expect(actionsFromLegacy(null, null)).toEqual([]);
    expect(actionsFromLegacy('bogus', L1)).toEqual([]);
  });
});

describe('mergeRulePlans', () => {
  it('returns an empty plan for no rules', () => {
    expect(mergeRulePlans([])).toEqual({
      labels: [],
      done: false,
      star: false,
      categoryId: null,
      snoozeDays: null,
      expiryType: null,
      tasks: [],
      push: false,
      snoozeRuleId: null,
    });
  });

  it('later category wins', () => {
    const plan = mergeRulePlans([
      { id: 'r1', actions: [{ id: 'a1', type: 'set_category', category_id: C1 }] },
      { id: 'r2', actions: [{ id: 'a2', type: 'set_category', category_id: C2 }] },
    ]);
    expect(plan.categoryId).toBe(C2);
  });

  it('later snooze and expiry win, and snooze remembers its rule', () => {
    const plan = mergeRulePlans([
      {
        id: 'r1',
        actions: [
          { id: 'a1', type: 'snooze', days: 2 },
          { id: 'a2', type: 'set_expiry', expiry_type: 'code' },
        ],
      },
      { id: 'r2', actions: [{ id: 'a3', type: 'snooze', days: 5 }] },
      { id: 'r3', actions: [{ id: 'a4', type: 'set_expiry', expiry_type: 'other' }] },
    ]);
    expect(plan.snoozeDays).toBe(5);
    expect(plan.snoozeRuleId).toBe('r2');
    expect(plan.expiryType).toBe('other');
  });

  it('done in any rule drops snooze and push', () => {
    const plan = mergeRulePlans([
      {
        id: 'r1',
        actions: [
          { id: 'a1', type: 'snooze', days: 2 },
          { id: 'a2', type: 'apply_label', label_id: L1 },
        ],
      },
      { id: 'r2', actions: [{ id: 'a3', type: 'send_push' }] },
      { id: 'r3', actions: [{ id: 'a4', type: 'mark_done' }] },
    ]);
    expect(plan.done).toBe(true);
    expect(plan.snoozeDays).toBeNull();
    expect(plan.snoozeRuleId).toBeNull();
    expect(plan.push).toBe(false);
    expect(plan.labels).toEqual([{ labelId: L1, ruleId: 'r1' }]);
  });

  it('keeps push and star when nothing is done', () => {
    const plan = mergeRulePlans([
      { id: 'r1', actions: [{ id: 'a1', type: 'send_push' }] },
      { id: 'r2', actions: [{ id: 'a2', type: 'star' }] },
    ]);
    expect(plan.push).toBe(true);
    expect(plan.star).toBe(true);
  });

  it('keeps tasks from two rules', () => {
    const plan = mergeRulePlans([
      { id: 'r1', actions: [{ id: 'a1', type: 'create_task', task_due: 'today' }] },
      { id: 'r2', actions: [{ id: 'a2', type: 'create_task', task_due: 'none' }] },
    ]);
    expect(plan.tasks).toEqual([
      { actionId: 'a1', ruleId: 'r1', due: 'today' },
      { actionId: 'a2', ruleId: 'r2', due: 'none' },
    ]);
  });

  it('de-duplicates labels, first rule wins', () => {
    const plan = mergeRulePlans([
      { id: 'r1', actions: [{ id: 'a1', type: 'apply_label', label_id: L1 }] },
      {
        id: 'r2',
        actions: [
          { id: 'a2', type: 'apply_label', label_id: L1 },
          { id: 'a3', type: 'apply_label', label_id: L2 },
        ],
      },
    ]);
    expect(plan.labels).toEqual([
      { labelId: L1, ruleId: 'r1' },
      { labelId: L2, ruleId: 'r2' },
    ]);
  });
});
