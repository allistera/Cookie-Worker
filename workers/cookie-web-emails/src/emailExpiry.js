// Email Expiry: how long each type of short-lived mail is kept before the
// mail-app-ingest cron soft-deletes it. Lives in users.prefs.emailExpiry,
// which message_expires_at() reads (migration 0132).
const DEFAULT_DAYS = { code: 1, promotion: 14, other: 7 };
const TYPES = /** @type {(keyof typeof DEFAULT_DAYS)[]} */ (Object.keys(DEFAULT_DAYS));
const MIN_DAYS = 1;
const MAX_DAYS = 365;

/** @param {unknown} days */
const validDays = (days) =>
  Number.isInteger(days) && Number(days) >= MIN_DAYS && Number(days) <= MAX_DAYS;

/** The settings as clients see them: off, with default days, where unusable. @param {any} stored */
function settingsFrom(stored) {
  return Object.fromEntries(
    TYPES.map((type) => [
      type,
      {
        enabled: stored?.[type]?.enabled === true,
        days: validDays(stored?.[type]?.days) ? stored[type].days : DEFAULT_DAYS[type],
      },
    ]),
  );
}

/** @param {any} stored */
function responseFor(stored) {
  return Response.json({ expiry: settingsFrom(stored), minDays: MIN_DAYS, maxDays: MAX_DAYS });
}

// GET /emails/expiry
/** @param {import('postgres').Sql} sql @param {string} userId */
export async function getEmailExpiry(sql, userId) {
  const [row] = await sql`
    SELECT u.prefs -> 'emailExpiry' AS settings FROM users u WHERE u.id = ${userId}
  `;
  return responseFor(row?.settings);
}

/**
 * PUT /emails/expiry — {expiry: {code?, promotion?, other?}}, each
 * {enabled, days}. A type left out is left as it is, so a page that loaded
 * its settings a while ago cannot undo a change made elsewhere since.
 *
 * Two times are kept for each type. Mail that arrived before enabledAt never
 * expires, so switching a type on cannot delete what is already there, and
 * nothing is deleted within a day of daysChangedAt, so the notice is seen
 * first. A type that did not change keeps both.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function putEmailExpiry(sql, userId, body) {
  const expiry = body?.expiry;
  const changed = TYPES.filter((type) => expiry?.[type] !== undefined);
  if (
    !changed.length ||
    !changed.every(
      (type) => typeof expiry[type]?.enabled === 'boolean' && validDays(expiry[type].days),
    )
  ) {
    return Response.json(
      {
        error: `expiry must give one or more of ${TYPES.join(', ')} an enabled flag and a whole number of days from ${MIN_DAYS} to ${MAX_DAYS}`,
      },
      { status: 400 },
    );
  }
  return sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT prefs -> 'emailExpiry' AS settings, extract(epoch FROM now())::float8 AS now
      FROM users WHERE id = ${userId} FOR UPDATE
    `;
    if (!row) return Response.json({ error: 'User not found' }, { status: 404 });
    const current = settingsFrom(row.settings);
    const next = Object.fromEntries(
      // A type the request leaves out keeps exactly what is stored for it,
      // unusable values included: rewriting those could start it deleting.
      TYPES.filter((type) => changed.includes(type) || row.settings?.[type] !== undefined).map(
        (type) => {
          const stored = row.settings?.[type];
          if (!changed.includes(type)) return [type, stored];
          const { enabled, days } = expiry[type];
          const enabledAt =
            enabled && current[type].enabled && Number.isFinite(stored.enabledAt)
              ? stored.enabledAt
              : row.now;
          const daysChangedAt =
            current[type].days === days && Number.isFinite(stored?.daysChangedAt)
              ? stored.daysChangedAt
              : row.now;
          return [type, { enabled, days, enabledAt, daysChangedAt }];
        },
      ),
    );
    // sql.json, never a pre-stringified string: see spamRetention.js.
    await tx`
      UPDATE users
      SET prefs = jsonb_set(coalesce(prefs, '{}'::jsonb), '{emailExpiry}', ${tx.json(next)}, true)
      WHERE id = ${userId}
    `;
    return responseFor(next);
  });
}
