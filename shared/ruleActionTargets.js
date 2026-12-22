// Who may a rule act for? Saving a rule and previewing one use the same
// ownership rules: every label must be one of the caller's user labels (not a
// system one), and every category one of the caller's categories.

/** @typedef {import('./ruleActions.js').RuleAction} RuleAction */

/**
 * Reports whether every label and category the actions name is the caller's.
 * With `lock`, FOR KEY SHARE holds them until the transaction ends, so a
 * concurrent delete waits and then cascades the new action rows away instead
 * of slipping in between this check and the insert. A preview writes nothing
 * and doesn't lock.
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {RuleAction[]} actions
 * @param {{lock?: boolean}} [options]
 * @returns {Promise<boolean>}
 */
export async function ownsRuleActionTargets(sql, userId, actions, { lock = false } = {}) {
  const labelIds = [
    ...new Set(actions.flatMap((action) => (action.label_id ? [action.label_id] : []))),
  ];
  const categoryIds = [
    ...new Set(actions.flatMap((action) => (action.category_id ? [action.category_id] : []))),
  ];
  const forKeyShare = lock ? sql`FOR KEY SHARE` : sql``;
  if (labelIds.length > 0) {
    const labels = await sql`
      SELECT l.id FROM labels l
      WHERE l.user_id = ${userId} AND l.kind = 'user' AND l.id = ANY(${labelIds}::uuid[])
      ${forKeyShare}
    `;
    if (labels.length !== labelIds.length) return false;
  }
  if (categoryIds.length > 0) {
    const categories = await sql`
      SELECT c.id FROM email_categories c
      WHERE c.user_id = ${userId} AND c.id = ANY(${categoryIds}::uuid[])
      ${forKeyShare}
    `;
    if (categories.length !== categoryIds.length) return false;
  }
  return true;
}
