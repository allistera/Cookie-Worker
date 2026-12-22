import { decodeCursor, encodeCursor, validId } from './pagination.js';

export function previewJson(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

// A preview is scoped to the caller, independent of stored rules (including
// their enabled state). Both preview endpoints accept only draft criteria.
export function previewOptions(body) {
  const labelId = body?.label_id ?? null;
  if (body?.action === 'apply_label') {
    if (!validId(labelId)) return null;
  } else if (body?.action !== 'mark_done' || labelId !== null) return null;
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
    return { labelId, after };
  } catch {
    return null;
  }
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string | null} labelId */
export async function ownsPreviewLabel(sql, userId, labelId) {
  if (!labelId) return true;
  const [label] =
    await sql`SELECT 1 FROM labels WHERE id=${labelId} AND user_id=${userId} AND kind='user'`;
  return Boolean(label);
}

// Use the same mailbox boundaries for both kinds of rule. Include Done
// and Snoozed, and exclude sent, deleted, screened, blocked and spam mail.
// Only AI preview needs message text sent from Postgres to the Worker.
/**
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {{labelId:string|null, after:any}} options
 * @param {import('postgres').Fragment} predicate
 * @param {number} limit @param {number} [bodyLimit]
 */
export async function previewPage(
  sql,
  userId,
  { labelId, after },
  predicate,
  limit,
  bodyLimit = 0,
) {
  const applied = labelId
    ? sql`EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ${labelId})`
    : sql`m.is_archived AND NOT m.is_unread`;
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
      m.from_name, m.from_address, m.subject, left(m.snippet, 180) AS snippet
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
  };
}
