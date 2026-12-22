import { decodeCursor, encodeCursor, validId } from './pagination.js';
import { actionsFromLegacy, normalizeRuleActions } from './ruleActions.js';

/** @typedef {import('./ruleActions.js').RuleAction} RuleAction */

export function previewJson(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

// A preview is scoped to the caller, independent of stored rules (including
// their enabled state). Both preview endpoints accept only draft criteria:
// `actions`, or the legacy action/label_id pair from a tab opened before rules
// carried a list of actions.
export function previewOptions(body) {
  let actions;
  if (body?.actions !== undefined) actions = normalizeRuleActions(body.actions);
  else {
    const labelId = body?.label_id ?? null;
    if (body?.action === 'apply_label') {
      if (!validId(labelId)) return null;
    } else if (body?.action !== 'mark_done' || labelId !== null) return null;
    actions = actionsFromLegacy(body.action, labelId);
  }
  if (!actions) return null;
  try {
    const after = decodeCursor(
      body.after,
      (value) =>
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value[0]) &&
        Number.isFinite(Date.parse(value[0])) &&
        new Date(value[0]).toISOString().slice(0, 23) === value[0].slice(0, 23) &&
        !value[0].startsWith('0000-') &&
        validId(value[1]),
    );
    return { actions, after };
  } catch {
    return null;
  }
}

// The same ownership rules as saving a rule: user labels only, and the
// caller's own categories.
/** @param {import('postgres').Sql} sql @param {string} userId @param {RuleAction[]} actions */
export async function ownsPreviewTargets(sql, userId, actions) {
  const labelIds = [...new Set(actions.flatMap((a) => (a.label_id ? [a.label_id] : [])))];
  const categoryIds = [...new Set(actions.flatMap((a) => (a.category_id ? [a.category_id] : [])))];
  if (labelIds.length) {
    const labels = await sql`
      SELECT id FROM labels WHERE user_id=${userId} AND kind='user' AND id = ANY(${labelIds}::uuid[])`;
    if (labels.length !== labelIds.length) return false;
  }
  if (categoryIds.length) {
    const categories = await sql`
      SELECT id FROM email_categories WHERE user_id=${userId} AND id = ANY(${categoryIds}::uuid[])`;
    if (categories.length !== categoryIds.length) return false;
  }
  return true;
}

// A match is already applied when every state-type action already holds.
// Snooze, expiry, task and push change nothing a message shows, so they never
// count, and a rule made only of them applies to every match.
/** @param {import('postgres').Sql} sql @param {RuleAction[]} actions */
function appliedPredicate(sql, actions) {
  const checks = actions.flatMap((action) => {
    switch (action.type) {
      case 'apply_label':
        return [
          sql`EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ${action.label_id ?? null})`,
        ];
      case 'mark_done':
        return [sql`(m.is_archived AND NOT m.is_unread)`];
      case 'star':
        return [sql`m.is_starred`];
      case 'set_category':
        // Uncategorized mail must compare false, not NULL, or the counts skip it.
        return [sql`m.category_id IS NOT DISTINCT FROM ${action.category_id ?? null}::uuid`];
      default:
        return [];
    }
  });
  if (!checks.length) return sql`false`;
  return checks.reduce((left, right) => sql`${left} AND ${right}`);
}

// Use the same mailbox boundaries for both kinds of rule. Include Done
// and Snoozed, and exclude sent, deleted, screened, blocked and spam mail.
// Only AI preview needs message text sent from Postgres to the Worker.
/**
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {{actions:RuleAction[], after:any}} options
 * @param {import('postgres').Fragment} predicate
 * @param {number} limit @param {number} [bodyLimit]
 */
export async function previewPage(
  sql,
  userId,
  { actions, after },
  predicate,
  limit,
  bodyLimit = 0,
) {
  const applied = appliedPredicate(sql, actions);
  // Only for the rows on this page. Same test as message_expiry_due_batch
  // (0138): a Paper Trail message never expires, whatever the rule sets.
  const paperTrail = actions.some((action) => action.type === 'set_expiry')
    ? sql`, EXISTS (SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id
        WHERE ml.message_id = m.id AND l.name = 'Paper Trail' AND l.kind = 'system') AS paper_trail`
    : sql``;
  const rows = await sql`
    WITH matches AS (
      SELECT m.id, m.sent_at, ${applied} AS applied
      FROM messages m
      WHERE m.user_id = ${userId} AND NOT m.is_deleted AND NOT m.is_sent
        AND m.screening_status = 'allowed'
        AND NOT EXISTS (SELECT 1 FROM message_ai ai WHERE ai.message_id = m.id AND ai.spam_verdict = 'spam')
        AND (${predicate})
        ${after ? sql`AND (m.sent_at,m.id) < (${after[0]}::timestamptz,${after[1]}::uuid)` : sql``}
    ), page AS (
      SELECT id, sent_at, applied
        ${bodyLimit || after ? sql`` : sql`,count(*) OVER () AS total, count(*) FILTER (WHERE NOT applied) OVER () AS affected`}
      FROM matches ORDER BY sent_at DESC, id DESC LIMIT ${limit + 1}
    )
    SELECT p.*, to_char(p.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp,
      m.from_name, m.from_address, m.subject, left(m.snippet, 180) AS snippet ${paperTrail}
      ${bodyLimit ? sql`,left(m.body_text, ${bodyLimit}) AS body` : sql``}
    FROM page p JOIN messages m ON m.id = p.id AND m.user_id = ${userId}
    ORDER BY p.sent_at DESC, p.id DESC`;
  const last = rows[limit - 1];
  return {
    rows: rows.slice(0, limit),
    nextCursor: rows.length > limit ? encodeCursor([last.stamp, last.id]) : null,
  };
}

// Project only list metadata. Never echo the AI input or untrusted model output.
export function previewMessage(row) {
  return {
    id: row.id,
    sentAt: row.stamp,
    fromName: row.from_name,
    fromAddress: row.from_address,
    subject: row.subject,
    snippet: row.snippet,
    alreadyApplied: row.applied,
    ...('paper_trail' in row ? { paper_trail: row.paper_trail } : {}),
  };
}
