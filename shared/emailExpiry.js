// One deadline expression for the reader and the cron. The caller supplies the
// message (m), owner (u), enrichment (ai) and owner's category (c). No model
// instructions or sender-supplied Date header can set a deletion deadline.
/** @param {import('postgres').Sql} sql */
export function expiryDeadline(sql) {
  return sql`CASE WHEN
    u.prefs -> 'emailExpiry' <> '{}'::jsonb
    AND NOT m.is_deleted AND NOT m.is_sent AND NOT m.is_starred AND NOT m.is_archived
    AND m.screening_status = 'allowed' AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
    AND ai.status = 'completed' AND ai.spam_verdict = 'inbox' AND ai.priority IS DISTINCT FROM 'high'
    AND lower(trim(coalesce(c.name, ''))) <> 'important'
    AND m.subject !~* '^[[:space:]]*(re|fw|fwd):|receipt|invoice|order confirmation|statement|security alert'
    AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)
    AND NOT EXISTS (
      SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id
      WHERE ml.message_id = m.id AND l.user_id = m.user_id AND l.name = 'Paper Trail'
    )
    THEN (
      SELECT CASE WHEN jsonb_typeof(rule -> 'days') = 'number'
                    AND rule ->> 'days' ~ '^[1-9][0-9]{0,2}$'
                    AND jsonb_typeof(rule -> 'since') = 'number'
                    AND rule -> 'since' BETWEEN '1'::jsonb AND '32503680000'::jsonb
                    AND rule -> 'days' <= '365'::jsonb
        THEN greatest(m.created_at, m.released_at, to_timestamp((rule ->> 'since')::double precision))
           + (rule ->> 'days')::integer * interval '24 hours'
      END
      FROM (SELECT u.prefs -> 'emailExpiry' -> (CASE
        WHEN m.subject ~* '(^|[^a-z])(verification|login|sign[ -]?in|one[ -]?time|security|authentication)[ -]?(code|passcode)([^a-z]|$)|one[ -]?time password|(^|[^a-z])otp([^a-z]|$)' THEN 'codes'
        WHEN m.subject ~* 'magic link|(login|sign[ -]?in|password reset|verification) link|reset your password' THEN 'links'
        WHEN lower(trim(c.name)) = 'promotions' OR (
          jsonb_typeof(m.headers) = 'array'
          AND jsonb_path_exists(m.headers, '$[*] ? (@.key like_regex "^list-unsubscribe$" flag "i")')
          AND m.subject ~* '[0-9]%[[:space:]]*off|flash sale|limited[ -]time offer|promo code|sale ends'
        ) THEN 'promotions'
      END) AS rule) policy
    )
  END`;
}
