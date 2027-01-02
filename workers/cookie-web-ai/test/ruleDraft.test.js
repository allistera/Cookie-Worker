import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, expect, test, vi } from 'vitest';
import { handleRuleDraft } from '../src/ruleDraft.js';
import { RULE_ACTION_TYPES } from '../../../shared/ruleActions.js';

const label = { id: '11111111-1111-4111-8111-111111111111', name: 'Finance' };
const category = { id: '33333333-3333-4333-8333-333333333333', name: 'Work' };
const NULLS = { label_id: null, category_id: null, days: null, expiry_type: null, task_due: null };
/** @param {Record<string, any>} action The model's strict output lists every key. */
const item = (action) => ({ ...NULLS, ...action });
const draft = {
  name: 'Bills',
  kind: 'conditions',
  prompt: null,
  actions: [item({ type: 'apply_label', label_id: label.id })],
  match_type: 'all',
  conditions: [{ field: 'from', operator: 'equals', value: 'billing@example.com' }],
};
const expected = {
  ...draft,
  actions: [{ type: 'apply_label', label_id: label.id }],
  action: 'apply_label',
  label_id: label.id,
};
const env = { OPENAI_API_KEY: 'test-key' };

/** @param {any} [output] */
function setup(output = { draft, error: null }) {
  const sql = vi
    .fn()
    .mockImplementation(async (strings) =>
      strings.join('?').includes('email_categories') ? [category] : [label],
    );
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ output_text: JSON.stringify(output) }),
  });
  vi.stubGlobal('fetch', fetchMock);
  return { sql, fetchMock };
}

afterEach(() => vi.unstubAllGlobals());

test('returns an unsaved validated draft using only owned user labels', async () => {
  const { sql, fetchMock } = setup();
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Tag bills Finance' },
    env,
  );
  await expectContractResponse('ai.ruleDraft', response);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ draft: expected, model: expect.any(String) });
  expect(sql).toHaveBeenCalledTimes(2);
  expect(sql.mock.calls[0][0].join('?')).toContain("user_id = ? AND kind = 'user'");
  expect(sql.mock.calls[0][1]).toBe('owner');
  expect(sql.mock.calls[1][0].join('?')).toContain('FROM email_categories WHERE user_id = ?');
  expect(sql.mock.calls[1][1]).toBe('owner');
  const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(JSON.parse(payload.input[1].content)).toEqual({
    instruction: 'Tag bills Finance',
    labels: [label],
    categories: [category],
  });
  expect(payload.text.format.strict).toBe(true);
});

test('draft returns actions', async () => {
  const actions = [
    item({ type: 'apply_label', label_id: label.id }),
    item({ type: 'star' }),
    item({ type: 'set_category', category_id: category.id }),
    item({ type: 'create_task', task_due: 'today' }),
    item({ type: 'send_push' }),
  ];
  const { sql, fetchMock } = setup({ draft: { ...draft, actions }, error: null });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Star bills, file them under Work, add a task and ping me' },
    env,
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.draft.actions).toEqual([
    { type: 'apply_label', label_id: label.id },
    { type: 'star' },
    { type: 'set_category', category_id: category.id },
    { type: 'create_task', task_due: 'today' },
    { type: 'send_push' },
  ]);
  // A tab built before actions reads the legacy mirror.
  expect(body.draft).toMatchObject({ action: 'apply_label', label_id: label.id });
  const { schema } = JSON.parse(fetchMock.mock.calls[0][1].body).text.format;
  const rule = schema.properties.draft.anyOf[1];
  expect(rule.required).toEqual(Object.keys(rule.properties));
  expect(rule.properties).not.toHaveProperty('action');
  const action = rule.properties.actions.items;
  expect(action.required).toEqual(Object.keys(action.properties));
  expect(action.properties.type.enum).toEqual(RULE_ACTION_TYPES);
  expect(action.additionalProperties).toBe(false);
});

test('draft with forbidden pair is rejected', async () => {
  const actions = [item({ type: 'mark_done' }), item({ type: 'snooze', days: 3 })];
  const { sql } = setup({ draft: { ...draft, actions }, error: null });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Archive and snooze bills' },
    env,
  );
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: 'AI rule generation failed. Please try again.' });
});

test.each([null, {}, { instruction: 4 }, { instruction: ' ' }, { instruction: 'x'.repeat(1001) }])(
  'rejects invalid input without external calls: %j',
  async (body) => {
    const { sql, fetchMock } = setup();
    const response = await handleRuleDraft(/** @type {any} */ (sql), 'owner', body, env);
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test('supports semantic matching and mark done without a label', async () => {
  const semantic = {
    ...draft,
    kind: 'ai',
    prompt: 'Unsolicited sales pitches',
    conditions: [],
    actions: [item({ type: 'mark_done' })],
  };
  const { sql } = setup({ draft: semantic, error: null });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Archive sales pitches' },
    env,
  );
  expect(await response.json()).toMatchObject({
    draft: { ...semantic, actions: [{ type: 'mark_done' }], action: 'mark_done', label_id: null },
  });
});

test('allows an unresolved tag for the user to select during review', async () => {
  const actions = [item({ type: 'apply_label' }), item({ type: 'star' })];
  const { sql } = setup({ draft: { ...draft, actions }, error: null });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Tag and star bills' },
    env,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    draft: {
      actions: [{ type: 'apply_label', label_id: null }, { type: 'star' }],
      action: 'apply_label',
      label_id: null,
    },
  });
});

test.each([
  { actions: [item({ type: 'apply_label', label_id: '22222222-2222-4222-8222-222222222222' })] },
  { actions: [item({ type: 'set_category', category_id: label.id })] },
  { actions: [item({ type: 'set_category' })] },
  { actions: [item({ type: 'apply_label' }), item({ type: 'apply_label' })] },
  { actions: [item({ type: 'snooze', days: 0 })] },
  { actions: [item({ type: 'set_expiry', expiry_type: 'forever' })] },
  { actions: [item({ type: 'star' }), item({ type: 'set_expiry', expiry_type: 'code' })] },
  { actions: [] },
  { actions: Array.from({ length: 11 }, () => item({ type: 'star' })) },
  { actions: [item({ type: 'delete' })] },
  { actions: undefined },
  { conditions: [] },
  { conditions: Array(11).fill(draft.conditions[0]) },
  { conditions: [{ field: 'subject', operator: 'regex', value: '.*' }] },
  { conditions: [{ field: 'from', operator: 'contains', value: '' }] },
  { conditions: [{ field: 'from', operator: 'contains', value: 'x'.repeat(201) }] },
  { kind: 'ai', prompt: 'x', conditions: draft.conditions },
  { prompt: 'mixed matchers' },
  { name: 'x'.repeat(101) },
  { match_type: 'none' },
])('rejects invalid or foreign-label model output: %j', async (changes) => {
  const { sql } = setup({ draft: { ...draft, ...changes }, error: null });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Filter mail' },
    env,
  );
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: 'AI rule generation failed. Please try again.' });
});

test('explains unsupported requests without saving a rule', async () => {
  const { sql } = setup({ draft: null, error: 'Rules cannot forward mail.' });
  const response = await handleRuleDraft(
    /** @type {any} */ (sql),
    'owner',
    { instruction: 'Forward everything' },
    env,
  );
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: 'Rules cannot forward mail.' });
  expect(sql).toHaveBeenCalledTimes(2);
});

test.each(['timeout', 'invalid json', 'refusal', 'upstream'])(
  'handles %s without exposing upstream details',
  async (failure) => {
    const { sql, fetchMock } = setup();
    if (failure === 'timeout') fetchMock.mockRejectedValue(new Error('secret upstream details'));
    else
      fetchMock.mockResolvedValue({
        ok: failure !== 'upstream',
        json: async () => ({ output_text: failure === 'invalid json' ? 'bad json' : '' }),
      });
    const response = await handleRuleDraft(
      /** @type {any} */ (sql),
      'owner',
      { instruction: 'Filter mail' },
      env,
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'AI rule generation failed. Please try again.',
    });
  },
);
