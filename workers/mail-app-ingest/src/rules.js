import { mergeRulePlans } from '../../../shared/ruleActions.js';
import { applyRulePlan, loadRuleActions } from './ruleActions.js';

/**
 * Deterministic tag rules: subject/body/from/to conditions a user defines in
 * Cookie-Web, matched against every inbound message. Unlike AI auto-tagging,
 * matching is exact string comparison, so it runs synchronously inside the
 * same transaction that stores the message — no async waitUntil, no
 * confidence threshold, no recovery cron.
 *
 * @param {any} record
 * @param {string} field
 * @returns {string}
 */
export function fieldValue(record, field) {
  switch (field) {
    case 'subject':
      return record.subject || '';
    case 'body':
      return record.bodyText || '';
    case 'from':
      return [record.fromName, record.fromAddress].filter(Boolean).join(' ');
    case 'to':
      return (record.recipients?.to || [])
        .map((recipient) => [recipient.name, recipient.address].filter(Boolean).join(' '))
        .join(', ');
    default:
      return '';
  }
}

/**
 * @param {any} record
 * @param {{field: string, operator: string, value: string}} condition
 * @returns {boolean}
 */
export function matchesCondition(record, condition) {
  const haystack = fieldValue(record, condition.field).toLowerCase();
  const needle = String(condition.value || '').toLowerCase();
  if (!needle) return false;
  switch (condition.operator) {
    case 'contains':
      return haystack.includes(needle);
    case 'equals':
      return haystack === needle;
    case 'starts_with':
      return haystack.startsWith(needle);
    case 'ends_with':
      return haystack.endsWith(needle);
    default:
      return false;
  }
}

/**
 * @param {any} record
 * @param {{matchType: string, conditions: {field: string, operator: string, value: string}[]}} rule
 * @returns {boolean}
 */
export function matchesRule(record, rule) {
  if (!rule.conditions.length) return false;
  return rule.matchType === 'any'
    ? rule.conditions.some((condition) => matchesCondition(record, condition))
    : rule.conditions.every((condition) => matchesCondition(record, condition));
}

/**
 * Fetches the user's enabled conditions rules and applies every match as one
 * plan: the matched rules' actions are merged in rule creation order (later
 * scalars win, and mark done cancels any snooze or push) and applied by
 * applyRulePlan. Runs inside the caller's storage transaction so a rule either
 * lands with the message or not at all. Prompt-defined rules
 * (label_rules.kind = 'ai') have no condition rows, so the inner join leaves
 * them out here; enrich.js evaluates those with the classifier.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 * @param {any} record
 * @returns {Promise<number>} number of matched rules that had an action to apply
 */
export async function applyLabelRules(tx, userId, messageUuid, record) {
  const rows = await tx`
    SELECT r.id AS rule_id, r.match_type, c.field, c.operator, c.value
    FROM label_rules r
    JOIN label_rule_conditions c ON c.rule_id = r.id
    WHERE r.user_id = ${userId} AND r.enabled
    ORDER BY r.created_at, r.id, c.position
  `;

  /** @type {Map<string, {id: string, matchType: string, conditions: {field: string, operator: string, value: string}[]}>} */
  const rules = new Map();
  for (const row of rows) {
    let rule = rules.get(row.rule_id);
    if (!rule) {
      rule = { id: row.rule_id, matchType: row.match_type, conditions: [] };
      rules.set(row.rule_id, rule);
    }
    rule.conditions.push({ field: row.field, operator: row.operator, value: row.value });
  }

  const matched = [...rules.values()].filter((rule) => matchesRule(record, rule));
  if (!matched.length) return 0;
  const loaded = await loadRuleActions(
    tx,
    matched.map((rule) => rule.id),
  );
  const acting = matched
    .map((rule) => ({ id: rule.id, actions: loaded.get(rule.id)?.actions ?? [] }))
    .filter((rule) => rule.actions.length > 0);
  if (!acting.length) return 0;

  const plan = mergeRulePlans(acting);
  // Snooze is the only store-time action that reads a time zone: use the
  // zone of the rule whose snooze survived the merge.
  const timeZone = (plan.snoozeRuleId && loaded.get(plan.snoozeRuleId)?.timeZone) || 'UTC';
  await applyRulePlan(tx, { userId, messageUuid, timeZone, phase: 'store' }, plan);
  return acting.length;
}
