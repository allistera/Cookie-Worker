// Ported from Cookie-Web's api/_lib/contacts.js.

// Autocomplete stays useful well below this; the bound exists so a
// pathological mailbox (mailing-list traffic, scraped inboxes) can't turn
// the response into megabytes. Keep established correspondents first.
const MAX_CONTACTS = 2000;

/**
 * The authenticated user's contacts — addresses that appear in their
 * mailbox (received senders or sent recipients). The contact projection
 * includes a message as soon as it arrives. Its presence alone therefore
 * cannot tell the reader that its sender is familiar. Count distinct days
 * of allowed mail by server arrival, never the sender's Date header.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
function fetchContacts(sql, userId) {
  return sql`
    WITH history AS (
      SELECT p.address, p.name, m.is_sent, m.created_at,
             m.screening_status = 'allowed' AND NOT m.is_sent
               AND coalesce(ai.spam_verdict, 'inbox') = 'inbox' AS eligible
        FROM contact_message_projection p
        JOIN messages m ON m.id = p.message_id AND m.user_id = p.user_id
        JOIN users u ON u.id = p.user_id
        LEFT JOIN message_ai ai ON ai.message_id = m.id
       WHERE p.user_id = ${userId} AND NOT m.is_deleted AND p.address <> lower(u.email)
    ), directory AS (
      SELECT address,
             (array_agg(name ORDER BY eligible DESC, created_at DESC)
                FILTER (WHERE name IS NOT NULL))[1] AS name,
             bool_or(is_sent) OR count(DISTINCT (created_at AT TIME ZONE 'UTC')::date)
                FILTER (WHERE eligible) >= 2 AS established
        FROM history GROUP BY address
    ), ranked AS (
      SELECT c.address, c.name, coalesce(d.decision = 'accepted', c.established) AS familiar
        FROM directory c
        LEFT JOIN sender_decisions d ON d.user_id = ${userId} AND d.address = c.address
       ORDER BY familiar DESC, c.name NULLS LAST, c.address
       LIMIT ${MAX_CONTACTS}
    )
    SELECT * FROM ranked ORDER BY name NULLS LAST, address
  `;
}

/**
 * GET /messages/contacts — autocomplete and the reader's sender checks.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function getContacts(sql, userId) {
  const rows = await fetchContacts(sql, userId);
  return Response.json(
    {
      contacts: rows.map((/** @type {any} */ row) => ({
        address: row.address,
        name: row.name,
        familiar: row.familiar,
      })),
    },
    // no-store: the browser HTTP cache is keyed by URL, not by account, so a
    // cached response could leak one account's correspondents to the next
    // account signed in on the same profile. The inbox store already keeps
    // its own in-memory copy per session (contactsLoaded), which is dropped
    // with the store on account change — that's the only cache we want.
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
