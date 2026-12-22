// Ported from Cookie-Web's api/_lib/label-rules.js, previously reached via
// api/labels.js?resource=rules purely to stay under Vercel Hobby's
// function-count limit. Now a clean path: GET/POST/PATCH/DELETE /labels/rules.
// Rule matching itself still runs in Cookie-Worker's mail-app-ingest — this
// only manages rule definitions. A rule is matched either by its conditions
// (kind = 'conditions', exact string matching at inbound storage time) or by
// a plain-language prompt (kind = 'ai', judged by the enrichment classifier
// alongside label auto-tagging). What a rule does is its list of actions
// (label_rule_actions); the legacy action/label_id columns are mirrored on
// every write for Workers built before that table.

import { validId } from '../../../shared/pagination.js';
import { validInvitationTimeZone } from '../../../shared/calendarInvitation.js';
import {
  actionsFromLegacy,
  legacyRuleColumns,
  normalizeRuleActions,
} from '../../../shared/ruleActions.js';

/** @typedef {import('../../../shared/ruleActions.js').RuleAction} RuleAction */

const FIELDS = ['subject', 'body', 'from', 'to'];
const OPERATORS = ['contains', 'equals', 'starts_with', 'ends_with'];
const MATCH_TYPES = ['all', 'any'];
const ACTIONS = ['apply_label', 'mark_done'];
const KINDS = ['conditions', 'ai'];
const MAX_NAME = 100;
const MAX_VALUE = 200;
const MAX_CONDITIONS = 10;
const MAX_PROMPT = 500;
// Every AI rule's prompt is fed to the enrichment classifier for every
// inbound email, so an unbounded set is an unbounded AI bill.
export const MAX_AI_RULES_PER_USER = 25;
const TOO_MANY_AI_RULES = Symbol('too many AI rules');
const UNKNOWN_TARGET = Symbol('unknown label or category');
const RULE_GONE = Symbol('rule gone');
const MAX_ACTIONS = 10;
const ACTION_PARAMS = ['label_id', 'category_id', 'days', 'expiry_type', 'task_due'];

/**
 * Takes the per-user rules lock for the rest of the transaction. Re-taking it
 * in the same transaction is harmless.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 */
async function lockRules(tx, userId) {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`label-rules:${userId}`})::bigint)`;
}

/**
 * Reports whether another AI rule fits. The caller holds the per-user rules
 * lock (as drafts do), since READ COMMITTED alone lets two concurrent requests
 * both see room for the last slot.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 */
async function hasRoomForAiRule(tx, userId) {
  const [{ count }] = await tx`
    SELECT count(*)::int AS count FROM label_rules r
    WHERE r.user_id = ${userId} AND r.kind = 'ai'
  `;
  return count < MAX_AI_RULES_PER_USER;
}

function tooManyAiRules() {
  return Response.json(
    { error: `You can have at most ${MAX_AI_RULES_PER_USER} AI rules` },
    { status: 429 },
  );
}

function unknownTarget() {
  return Response.json({ error: 'Unknown label or category' }, { status: 400 });
}

/**
 * The time zone a rule was sent with, exactly as sent (Intl would resolve
 * Asia/Kolkata to Asia/Calcutta, which Postgres may not know), or null when it
 * is not an IANA name. Offsets such as +05:30 are refused: Intl accepts them,
 * but they are not names.
 *
 * @param {unknown} value
 */
function normalizeTimeZone(value) {
  if (typeof value !== 'string' || /^[+-]/.test(value)) return null;
  return validInvitationTimeZone(value) ? value : null;
}

/**
 * A body's actions, or the 400 that says why they are invalid. Each action is
 * checked on its own first, so a combination the rules forbid gets its own
 * message.
 *
 * @param {unknown} input
 * @returns {{actions: RuleAction[]} | {error: Response}}
 */
function parseActions(input) {
  const actions = normalizeRuleActions(input);
  if (actions) return { actions };
  const eachValid =
    Array.isArray(input) &&
    input.length >= 1 &&
    input.length <= MAX_ACTIONS &&
    input.every((item) => normalizeRuleActions([item]));
  return {
    error: Response.json(
      {
        error: eachValid ? 'Those actions cannot be combined' : 'A rule needs 1-10 valid actions',
      },
      { status: 400 },
    ),
  };
}

/**
 * Locks the labels and categories the actions name, and reports whether every
 * one is the caller's: a user label (not a system one) or one of their
 * categories. FOR KEY SHARE holds them until the transaction ends, so a
 * concurrent delete waits and then cascades the new action rows away instead
 * of slipping in between this check and the insert.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {RuleAction[]} actions
 */
async function ownsActionTargets(tx, userId, actions) {
  const labelIds = [
    ...new Set(actions.flatMap((action) => (action.label_id ? [action.label_id] : []))),
  ];
  const categoryIds = [
    ...new Set(actions.flatMap((action) => (action.category_id ? [action.category_id] : []))),
  ];
  if (labelIds.length > 0) {
    const labels = await tx`
      SELECT l.id FROM labels l
      WHERE l.user_id = ${userId} AND l.kind = 'user' AND l.id = ANY(${labelIds}::uuid[])
      FOR KEY SHARE
    `;
    if (labels.length !== labelIds.length) return false;
  }
  if (categoryIds.length > 0) {
    const categories = await tx`
      SELECT c.id FROM email_categories c
      WHERE c.user_id = ${userId} AND c.id = ANY(${categoryIds}::uuid[])
      FOR KEY SHARE
    `;
    if (categories.length !== categoryIds.length) return false;
  }
  return true;
}

/**
 * Replaces a rule's action rows, each at its index.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} ruleId
 * @param {RuleAction[]} actions
 * @param {{replace: boolean}} options
 */
async function writeActions(tx, ruleId, actions, { replace }) {
  if (replace) await tx`DELETE FROM label_rule_actions WHERE rule_id = ${ruleId}`;
  const rows = actions.map((action, position) => ({ ...action, position }));
  await tx`
    INSERT INTO label_rule_actions
      (rule_id, type, label_id, category_id, days, expiry_type, task_due, position)
    SELECT ${ruleId}, row.type, row.label_id, row.category_id, row.days, row.expiry_type,
           row.task_due, row.position
    FROM json_to_recordset(${rows}::json)
      AS row(type text, label_id uuid, category_id uuid, days int, expiry_type text,
             task_due text, position int)
  `;
}

/**
 * A stored action row as the API shows it: its type and only the keys that
 * type uses.
 *
 * @param {Record<string, any>} row
 * @returns {RuleAction}
 */
function actionView(row) {
  /** @type {Record<string, unknown>} */
  const action = { type: row.type };
  for (const key of ACTION_PARAMS) {
    if (row[key] !== null && row[key] !== undefined) action[key] = row[key];
  }
  return /** @type {RuleAction} */ (action);
}

/**
 * A rule's stored actions in order, or its legacy columns' when it has no
 * action rows (written by an API built before label_rule_actions).
 *
 * @param {Record<string, any>[]} rows
 * @param {{action: string | null, label_id: string | null}} rule
 */
function storedActions(rows, rule) {
  return rows.length > 0 ? rows.map(actionView) : actionsFromLegacy(rule.action, rule.label_id);
}

/** @param {unknown} value */
function normalizePrompt(value) {
  const prompt = String(value ?? '').trim();
  return prompt && prompt.length <= MAX_PROMPT ? prompt : null;
}

/** @param {any} input */
export function normalizeConditions(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_CONDITIONS) return null;
  const conditions = [];
  for (const raw of input) {
    const field = String(raw?.field ?? '');
    const operator = String(raw?.operator ?? '');
    const value = String(raw?.value ?? '').trim();
    if (
      !FIELDS.includes(field) ||
      !OPERATORS.includes(operator) ||
      !value ||
      value.length > MAX_VALUE
    ) {
      return null;
    }
    conditions.push({ field, operator, value });
  }
  return conditions;
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function listRules(sql, userId) {
  const rows = await sql`
    SELECT r.id, r.name, r.label_id, r.action, r.kind, r.prompt, r.match_type, r.enabled,
           r.time_zone, r.created_at, c.id AS condition_id, c.field, c.operator, c.value,
           c.position
    FROM label_rules r
    LEFT JOIN label_rule_conditions c ON c.rule_id = r.id
    WHERE r.user_id = ${userId}
    ORDER BY r.created_at, c.position
  `;
  /** @type {any[]} */
  const rules = [];
  const byId = new Map();
  for (const row of rows) {
    let rule = byId.get(row.id);
    if (!rule) {
      rule = {
        id: row.id,
        name: row.name,
        label_id: row.label_id,
        action: row.action,
        kind: row.kind ?? 'conditions',
        prompt: row.prompt ?? null,
        match_type: row.match_type,
        enabled: row.enabled,
        time_zone: row.time_zone ?? 'UTC',
        conditions: [],
        actions: [],
      };
      byId.set(row.id, rule);
      rules.push(rule);
    }
    if (row.condition_id) {
      rule.conditions.push({
        id: row.condition_id,
        field: row.field,
        operator: row.operator,
        value: row.value,
      });
    }
  }
  if (rules.length > 0) {
    const actionRows = await sql`
      SELECT a.rule_id, a.type, a.label_id, a.category_id, a.days, a.expiry_type, a.task_due
      FROM label_rule_actions a
      JOIN label_rules r ON r.id = a.rule_id
      WHERE r.user_id = ${userId}
      ORDER BY a.rule_id, a.position, a.id
    `;
    /** @type {Map<string, any[]>} */
    const actionsByRule = new Map();
    for (const row of actionRows) {
      const list = actionsByRule.get(row.rule_id) ?? [];
      list.push(row);
      actionsByRule.set(row.rule_id, list);
    }
    for (const rule of rules) rule.actions = storedActions(actionsByRule.get(rule.id) ?? [], rule);
  }
  return Response.json({ rules });
}

function invalidTimeZone() {
  return Response.json({ error: 'time_zone must be an IANA time zone name' }, { status: 400 });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function createRule(sql, userId, body) {
  const name = String(body?.name ?? '').trim() || null;
  // A body with actions says what the rule does; an older client's
  // action/label_id is translated into the same list.
  const hasActions = Object.hasOwn(body ?? {}, 'actions');
  const action = ACTIONS.includes(body?.action) ? body.action : 'apply_label';
  const labelId = validId(body?.label_id) ? String(body.label_id) : null;
  const matchType = MATCH_TYPES.includes(body?.match_type) ? body.match_type : 'all';
  const enabled = body?.enabled === true || body?.enabled === false ? body.enabled : true;
  const kind = KINDS.includes(body?.kind) ? body.kind : 'conditions';
  // An AI rule is its prompt; a conditions rule is its conditions. Neither
  // kind may carry the other's matcher.
  const prompt = kind === 'ai' ? normalizePrompt(body?.prompt) : null;
  const hasConditions = Array.isArray(body?.conditions) && body.conditions.length > 0;
  const conditions =
    kind === 'ai' ? (hasConditions ? null : []) : normalizeConditions(body?.conditions);

  if (
    !conditions ||
    (kind === 'ai' && !prompt) ||
    (kind === 'conditions' && body?.prompt) ||
    (name && name.length > MAX_NAME) ||
    (!hasActions && ((action === 'apply_label' && !labelId) || (action === 'mark_done' && labelId)))
  ) {
    return Response.json(
      {
        error:
          'A valid action (with label_id for apply_label) and either 1-10 valid conditions or an AI prompt (max 500 chars) are required',
      },
      { status: 400 },
    );
  }

  /** @type {RuleAction[]} */
  let actions;
  if (hasActions) {
    const parsed = parseActions(body.actions);
    if ('error' in parsed) return parsed.error;
    actions = parsed.actions;
  } else {
    actions = actionsFromLegacy(action, labelId);
  }
  const timeZone = Object.hasOwn(body ?? {}, 'time_zone')
    ? normalizeTimeZone(body.time_zone)
    : 'UTC';
  if (!timeZone) return invalidTimeZone();
  const legacy = legacyRuleColumns(actions);

  const positionedConditions = conditions.map((condition, position) => ({
    ...condition,
    position,
  }));
  let rule;
  try {
    rule = await sql.begin(async (tx) => {
      await lockRules(tx, userId);
      if (kind === 'ai' && !(await hasRoomForAiRule(tx, userId))) return TOO_MANY_AI_RULES;
      if (!(await ownsActionTargets(tx, userId, actions))) return UNKNOWN_TARGET;
      const [inserted] = await tx`
        INSERT INTO label_rules
          (user_id, label_id, name, action, kind, prompt, match_type, enabled, time_zone)
        VALUES (${userId}, ${legacy.label_id}, ${name}, ${legacy.action}, ${kind}, ${prompt},
                ${matchType}, ${enabled}, ${timeZone})
        RETURNING id, name, label_id, action, kind, prompt, match_type, enabled, time_zone
      `;

      if (positionedConditions.length > 0) {
        await tx`
          INSERT INTO label_rule_conditions (rule_id, field, operator, value, position)
          SELECT ${inserted.id}, row.field, row.operator, row.value, row.position
          FROM json_to_recordset(${positionedConditions}::json)
            AS row(field text, operator text, value text, position int)
        `;
      }
      await writeActions(tx, inserted.id, actions, { replace: false });
      return inserted;
    });
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'create_rule_failed',
        message: /** @type {Error} */ (error).message,
      }),
    );
    return Response.json({ error: 'Failed to create rule' }, { status: 500 });
  }
  if (rule === TOO_MANY_AI_RULES) return tooManyAiRules();
  if (rule === UNKNOWN_TARGET) return unknownTarget();

  return Response.json(
    { rule: { ...rule, conditions: positionedConditions, actions } },
    { status: 201 },
  );
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function updateRule(sql, userId, body) {
  const id = validId(body?.id) ? String(body.id) : null;
  const hasName = Object.hasOwn(body ?? {}, 'name');
  const hasActions = Object.hasOwn(body ?? {}, 'actions');
  // An older client's action/label_id only counts when there is no actions
  // list, which always wins.
  const hasAction = !hasActions && Object.hasOwn(body ?? {}, 'action');
  const hasLabelId = !hasActions && Object.hasOwn(body ?? {}, 'label_id');
  const hasMatchType = Object.hasOwn(body ?? {}, 'match_type');
  const hasEnabled = Object.hasOwn(body ?? {}, 'enabled');
  const hasConditions = Object.hasOwn(body ?? {}, 'conditions');
  const hasKind = Object.hasOwn(body ?? {}, 'kind');
  const hasPrompt = Object.hasOwn(body ?? {}, 'prompt');
  const hasTimeZone = Object.hasOwn(body ?? {}, 'time_zone');

  const name = String(body?.name ?? '').trim() || null;
  const labelId = validId(body?.label_id) ? String(body.label_id) : null;
  const conditions = hasConditions ? normalizeConditions(body?.conditions) : undefined;
  const prompt = hasPrompt ? normalizePrompt(body?.prompt) : undefined;

  if (
    !id ||
    (!hasName &&
      !hasActions &&
      !hasAction &&
      !hasLabelId &&
      !hasMatchType &&
      !hasEnabled &&
      !hasConditions &&
      !hasKind &&
      !hasPrompt &&
      !hasTimeZone) ||
    (hasAction && !ACTIONS.includes(body.action)) ||
    (hasLabelId && !labelId) ||
    (hasName && name && name.length > MAX_NAME) ||
    (hasMatchType && !MATCH_TYPES.includes(body.match_type)) ||
    (hasEnabled && body.enabled !== true && body.enabled !== false) ||
    (hasConditions && !conditions) ||
    (hasKind && !KINDS.includes(body.kind)) ||
    (hasPrompt && !prompt)
  ) {
    return Response.json({ error: 'id and a valid rule update are required' }, { status: 400 });
  }
  /** @type {RuleAction[] | null} */
  let actions = null;
  if (hasActions) {
    const parsed = parseActions(body.actions);
    if ('error' in parsed) return parsed.error;
    actions = parsed.actions;
  }
  // null keeps the stored time zone.
  const timeZone = hasTimeZone ? normalizeTimeZone(body.time_zone) : null;
  if (hasTimeZone && !timeZone) return invalidTimeZone();

  const [existing] = await sql`
    SELECT r.name, r.label_id, r.action, r.kind, r.prompt, r.match_type, r.enabled
    FROM label_rules r
    WHERE r.id = ${id} AND r.user_id = ${userId}
  `;
  if (!existing) {
    return Response.json({ error: 'Rule not found' }, { status: 404 });
  }

  // The matcher follows the kind: an AI rule keeps (or takes) a prompt and
  // drops any conditions; a conditions rule keeps (or takes) conditions and
  // drops any prompt. Switching from AI to conditions therefore has to bring
  // conditions along, as there are none to keep.
  const existingKind = existing.kind ?? 'conditions';
  const resultKind = hasKind ? body.kind : existingKind;
  const resultPrompt = resultKind === 'ai' ? (hasPrompt ? prompt : existing.prompt) : null;
  if (
    (resultKind === 'ai' && (!resultPrompt || (conditions?.length ?? 0) > 0)) ||
    (resultKind === 'conditions' && (hasPrompt || (existingKind === 'ai' && !hasConditions)))
  ) {
    return Response.json(
      { error: 'an AI rule needs a prompt and no conditions; a conditions rule needs conditions' },
      { status: 400 },
    );
  }

  if (hasAction || hasLabelId) {
    const resultAction = hasAction ? body.action : existing.action;
    // mark_done clears any label, even one already on the rule, since a
    // legacy rule can only carry a label meaningful to its own action.
    const resultLabelId =
      resultAction === 'mark_done' ? null : hasLabelId ? labelId : existing.label_id;

    if (
      (resultAction === 'apply_label' && !resultLabelId) ||
      (resultAction === 'mark_done' && hasLabelId)
    ) {
      return Response.json(
        { error: 'apply_label requires label_id; mark_done cannot set one' },
        { status: 400 },
      );
    }
    actions = actionsFromLegacy(resultAction, resultLabelId);
  }
  // The legacy columns change only with the actions they mirror.
  const legacy = actions ? legacyRuleColumns(actions) : null;

  // Conditions are replaced when supplied, and cleared when the rule becomes
  // (or stays) an AI rule; null leaves them untouched.
  const positionedConditions =
    resultKind === 'ai'
      ? []
      : hasConditions
        ? /** @type {any[]} */ (conditions).map((condition, position) => ({
            ...condition,
            position,
          }))
        : null;

  const updated = await sql.begin(async (tx) => {
    // Actions are replaced, and their labels and categories checked, under
    // the per-user lock.
    if (resultKind === 'ai' || actions) await lockRules(tx, userId);
    // Turning a conditions rule into an AI rule is bounded like creating one.
    // The kind is re-read under the lock, as the pre-transaction read can be
    // stale against a concurrent update of this same rule.
    if (resultKind === 'ai') {
      const [current] = await tx`
        SELECT r.kind FROM label_rules r
        WHERE r.id = ${id} AND r.user_id = ${userId}
        FOR UPDATE
      `;
      if (current && current.kind !== 'ai' && !(await hasRoomForAiRule(tx, userId))) {
        return TOO_MANY_AI_RULES;
      }
    }
    if (actions && !(await ownsActionTargets(tx, userId, actions))) return UNKNOWN_TARGET;
    const [row] = await tx`
      UPDATE label_rules r
      SET name = ${hasName ? name : existing.name},
          label_id = CASE WHEN ${legacy !== null}::boolean
                          THEN ${legacy?.label_id ?? null}::uuid ELSE r.label_id END,
          action = COALESCE(${legacy?.action ?? null}, r.action),
          kind = ${resultKind},
          prompt = ${resultPrompt},
          match_type = ${hasMatchType ? body.match_type : existing.match_type},
          enabled = ${hasEnabled ? body.enabled : existing.enabled},
          time_zone = COALESCE(${timeZone}, r.time_zone),
          updated_at = now()
      WHERE r.id = ${id} AND r.user_id = ${userId}
      RETURNING r.id, r.name, r.label_id, r.action, r.kind, r.prompt, r.match_type, r.enabled,
                r.time_zone
    `;
    // Deleted since the first read: there is nothing to hang actions on.
    if (!row) return RULE_GONE;
    if (positionedConditions) {
      await tx`DELETE FROM label_rule_conditions WHERE rule_id = ${id}`;
      if (positionedConditions.length > 0) {
        await tx`
          INSERT INTO label_rule_conditions (rule_id, field, operator, value, position)
          SELECT ${id}, row.field, row.operator, row.value, row.position
          FROM json_to_recordset(${positionedConditions}::json)
            AS row(field text, operator text, value text, position int)
        `;
      }
    }
    if (actions) await writeActions(tx, id, actions, { replace: true });
    return row;
  });
  if (updated === TOO_MANY_AI_RULES) return tooManyAiRules();
  if (updated === UNKNOWN_TARGET) return unknownTarget();
  if (updated === RULE_GONE) return Response.json({ error: 'Rule not found' }, { status: 404 });
  const rule = /** @type {Record<string, any>} */ (updated);

  const rows =
    positionedConditions ??
    (await sql`
      SELECT field, operator, value, position FROM label_rule_conditions
      WHERE rule_id = ${id} ORDER BY position
    `);
  const ruleActions =
    actions ??
    storedActions(
      await sql`
        SELECT type, label_id, category_id, days, expiry_type, task_due
        FROM label_rule_actions
        WHERE rule_id = ${id} ORDER BY position, id
      `,
      /** @type {any} */ (rule),
    );
  return Response.json({ rule: { ...rule, conditions: rows, actions: ruleActions } });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function deleteRule(sql, userId, body) {
  const id = validId(body?.id) ? String(body.id) : null;
  if (!id) {
    return Response.json({ error: 'id is required' }, { status: 400 });
  }
  const rows = await sql`
    DELETE FROM label_rules r
    WHERE r.id = ${id} AND r.user_id = ${userId}
    RETURNING r.id
  `;
  if (rows.length === 0) {
    return Response.json({ error: 'Rule not found' }, { status: 404 });
  }
  return Response.json({ ok: true });
}
