// What a mail rule can do. The API validates the actions it stores here, and
// mail ingest merges the actions of every rule that matched one email into a
// single plan. Everything in this module is pure: no database, no I/O.

import { validId } from './pagination.js';

/**
 * @typedef {object} RuleAction
 * @property {string} type
 * @property {string} [label_id]
 * @property {string} [category_id]
 * @property {number} [days]
 * @property {string} [expiry_type]
 * @property {string} [task_due]
 */

/**
 * @typedef {object} RulePlan
 * @property {{labelId: string, ruleId: string}[]} labels
 * @property {boolean} done
 * @property {boolean} star
 * @property {string | null} categoryId
 * @property {number | null} snoozeDays
 * @property {string | null} expiryType
 * @property {{actionId: string, ruleId: string, due: string}[]} tasks
 * @property {boolean} push
 * @property {string | null} snoozeRuleId The rule whose snooze survived.
 */

export const RULE_ACTION_TYPES = [
  'apply_label',
  'mark_done',
  'star',
  'set_category',
  'snooze',
  'set_expiry',
  'create_task',
  'send_push',
];

const MAX_RULE_ACTIONS = 10;
const MIN_SNOOZE_DAYS = 1;
const MAX_SNOOZE_DAYS = 30;
const EXPIRY_TYPES = ['code', 'promotion', 'other'];
const TASK_DUE_VALUES = ['today', 'none'];

const FORBIDDEN_PAIRS = [
  ['mark_done', 'snooze'],
  ['mark_done', 'send_push'],
  ['snooze', 'send_push'],
  ['star', 'set_expiry'],
  ['snooze', 'set_expiry'],
];

/**
 * Validates one action and returns a copy with only the keys its type uses,
 * or null when it is invalid.
 * @param {unknown} item
 * @returns {RuleAction | null}
 */
function normalizeAction(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = /** @type {Record<string, unknown>} */ (item);
  switch (raw.type) {
    case 'apply_label':
      return validId(raw.label_id)
        ? { type: 'apply_label', label_id: /** @type {string} */ (raw.label_id) }
        : null;
    case 'set_category':
      return validId(raw.category_id)
        ? { type: 'set_category', category_id: /** @type {string} */ (raw.category_id) }
        : null;
    case 'snooze':
      return typeof raw.days === 'number' &&
        Number.isInteger(raw.days) &&
        raw.days >= MIN_SNOOZE_DAYS &&
        raw.days <= MAX_SNOOZE_DAYS
        ? { type: 'snooze', days: raw.days }
        : null;
    case 'set_expiry':
      return typeof raw.expiry_type === 'string' && EXPIRY_TYPES.includes(raw.expiry_type)
        ? { type: 'set_expiry', expiry_type: raw.expiry_type }
        : null;
    case 'create_task':
      return typeof raw.task_due === 'string' && TASK_DUE_VALUES.includes(raw.task_due)
        ? { type: 'create_task', task_due: raw.task_due }
        : null;
    case 'mark_done':
    case 'star':
    case 'send_push':
      return { type: raw.type };
    default:
      return null;
  }
}

/**
 * Validates a rule's actions against the limits in the rule design. Keeps only
 * the keys each type uses (unrelated keys are dropped, not rejected, so older
 * clients keep working). Returns null on any violation.
 * @param {unknown} input
 * @returns {RuleAction[] | null}
 */
export function normalizeRuleActions(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_RULE_ACTIONS) return null;
  /** @type {RuleAction[]} */
  const actions = [];
  for (const item of input) {
    const action = normalizeAction(item);
    if (!action) return null;
    actions.push(action);
  }
  const types = actions.map((action) => action.type);
  for (const type of RULE_ACTION_TYPES) {
    if (type !== 'apply_label' && types.filter((t) => t === type).length > 1) return null;
  }
  const labelIds = actions.filter((a) => a.type === 'apply_label').map((a) => a.label_id);
  if (new Set(labelIds).size !== labelIds.length) return null;
  if (FORBIDDEN_PAIRS.some(([a, b]) => types.includes(a) && types.includes(b))) return null;
  return actions;
}

/**
 * The legacy label_rules.action and label_id columns, which stay mirrored on
 * every write: mark_done wins, and the label is the first apply_label's.
 * @param {RuleAction[]} actions
 * @returns {{action: 'apply_label' | 'mark_done', label_id: string | null}}
 */
export function legacyRuleColumns(actions) {
  const firstLabel = actions.find((action) => action.type === 'apply_label');
  return {
    action: actions.some((action) => action.type === 'mark_done') ? 'mark_done' : 'apply_label',
    label_id: firstLabel?.label_id ?? null,
  };
}

/**
 * Actions for a rule that only has the legacy columns. An apply_label rule
 * without a label has nothing to do.
 * @param {string | null} action
 * @param {string | null} labelId
 * @returns {RuleAction[]}
 */
export function actionsFromLegacy(action, labelId) {
  /** @type {RuleAction[]} */
  const actions = [];
  if (labelId && (action === 'apply_label' || action === 'mark_done')) {
    actions.push({ type: 'apply_label', label_id: labelId });
  }
  if (action === 'mark_done') actions.push({ type: 'mark_done' });
  return actions;
}

/**
 * Merges the actions of every rule that matched one email into one plan.
 * Rules apply in the given order and later scalars win; labels are
 * de-duplicated (the first rule wins) and every task is kept. Marking done
 * cancels snooze and push.
 * @param {{id: string, actions: (RuleAction & {id: string})[]}[]} rules
 * @returns {RulePlan}
 */
export function mergeRulePlans(rules) {
  /** @type {RulePlan} */
  const plan = {
    labels: [],
    done: false,
    star: false,
    categoryId: null,
    snoozeDays: null,
    expiryType: null,
    tasks: [],
    push: false,
    snoozeRuleId: null,
  };
  const seenLabels = new Set();
  for (const rule of rules) {
    for (const action of rule.actions) {
      switch (action.type) {
        case 'apply_label':
          if (action.label_id && !seenLabels.has(action.label_id)) {
            seenLabels.add(action.label_id);
            plan.labels.push({ labelId: action.label_id, ruleId: rule.id });
          }
          break;
        case 'mark_done':
          plan.done = true;
          break;
        case 'star':
          plan.star = true;
          break;
        case 'set_category':
          plan.categoryId = action.category_id ?? null;
          break;
        case 'snooze':
          plan.snoozeDays = action.days ?? null;
          plan.snoozeRuleId = rule.id;
          break;
        case 'set_expiry':
          plan.expiryType = action.expiry_type ?? null;
          break;
        case 'create_task':
          plan.tasks.push({ actionId: action.id, ruleId: rule.id, due: action.task_due ?? 'none' });
          break;
        case 'send_push':
          plan.push = true;
          break;
      }
    }
  }
  if (plan.done) {
    plan.snoozeDays = null;
    plan.snoozeRuleId = null;
    plan.push = false;
  }
  return plan;
}
