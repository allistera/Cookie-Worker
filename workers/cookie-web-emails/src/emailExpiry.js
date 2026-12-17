// Zero disables a rule. The activation time is always assigned by Postgres.
const rules = ['codes', 'promotions', 'links'];

/** @param {unknown} value */
function validDays(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 365;
}

/** @param {any} stored */
function settings(stored) {
  return Response.json({
    emailExpiry: Object.fromEntries(
      rules.map((key) => {
        const days = stored?.[key]?.days;
        return [key, validDays(days) ? days : 0];
      }),
    ),
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function getEmailExpiry(sql, userId) {
  const [row] = await sql`SELECT prefs -> 'emailExpiry' AS expiry FROM users WHERE id = ${userId}`;
  return settings(row?.expiry);
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body */
export async function putEmailExpiry(sql, userId, body) {
  const days = body?.emailExpiry;
  if (
    !days ||
    !rules.every((key) => validDays(days[key])) ||
    Object.keys(days).length !== rules.length
  ) {
    return Response.json(
      { error: 'Set codes, promotions and links to whole days from 1 to 365, or 0 for off.' },
      { status: 400 },
    );
  }

  // Preserve unchanged clocks, including on a retried save. Enabling or changing
  // one rule gives existing matches a full notice period without affecting others.
  const [row] = await sql`
    UPDATE users u SET prefs = coalesce(u.prefs, '{}'::jsonb) || jsonb_build_object(
      'emailExpiry', (
        SELECT coalesce(jsonb_object_agg(key,
          CASE WHEN u.prefs -> 'emailExpiry' -> key -> 'days' = value
            THEN u.prefs -> 'emailExpiry' -> key
            ELSE jsonb_build_object('days', value, 'since', extract(epoch FROM now()))
          END), '{}'::jsonb)
        FROM jsonb_each(${sql.json(days)}::jsonb)
        WHERE value <> '0'::jsonb
      )
    )
    WHERE u.id = ${userId}
    RETURNING prefs -> 'emailExpiry' AS expiry
  `;
  if (!row) return Response.json({ error: 'User not found' }, { status: 404 });
  return settings(row.expiry);
}
