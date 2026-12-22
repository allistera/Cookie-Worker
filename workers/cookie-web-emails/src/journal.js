// The client sends consecutive local midnights as UTC instants. A clock
// change can make the interval shorter or longer than 24 hours.
/** @param {string | null} value */
function instant(value) {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

const LIMIT = 50;

/**
 * GET /emails/journal — include Done mail so clearing the inbox preserves
 * the day's highlights. No bodies, previews, read receipts or read mutations.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function getJournalEmails(sql, userId, url) {
  const from = instant(url.searchParams.get('from'));
  const to = instant(url.searchParams.get('to'));
  const hours = (to - from) / 3_600_000;
  if (!(hours >= 22 && hours <= 26)) {
    return Response.json({ error: 'Expected one local day in UTC' }, { status: 400 });
  }

  const rows = await sql`
    SELECT m.id, m.subject, m.from_name, m.from_address, m.sent_at
    FROM messages m
    JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN email_categories c ON c.user_id = m.user_id AND c.id = m.category_id
    WHERE m.user_id = ${userId}
      AND m.sent_at >= ${new Date(from)} AND m.sent_at < ${new Date(to)}
      AND NOT m.is_deleted AND NOT m.is_sent AND m.screening_status = 'allowed'
      AND ai.status = 'completed' AND ai.spam_verdict IS DISTINCT FROM 'spam'
      AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
      AND (m.is_starred OR ai.priority = 'high' OR lower(btrim(c.name)) = 'important')
    ORDER BY m.sent_at DESC, m.id DESC
    LIMIT ${LIMIT + 1}
  `;
  return Response.json({ emails: rows.slice(0, LIMIT), truncated: rows.length > LIMIT });
}
