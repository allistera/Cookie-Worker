import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';

// Keep the cutoff after Resume so retries and mail still being classified
// cannot turn into a backlog of ordinary notifications. A missing preference
// means this account has never paused on the server.
/** @param {import('postgres').Sql} sql @param {string} userId @param {Request} request */
export async function handleInboxPause(sql, userId, request) {
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method === 'GET') {
    const [row] = await sql`
      SELECT prefs ->> 'importantOnlyUntil' = 'infinity' AS paused
      FROM users WHERE id = ${userId}`;
    return Response.json({ paused: row?.paused ?? null }, { headers });
  }
  if (request.method !== 'PUT') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, PUT' } });
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    const response = bodyErrorResponse(error);
    if (response) return response;
    throw error;
  }
  if (
    !body ||
    typeof body !== 'object' ||
    !('paused' in body) ||
    typeof body.paused !== 'boolean'
  ) {
    return Response.json({ error: 'Expected a boolean paused field' }, { status: 400 });
  }
  // Idempotent Resume must not move the cutoff and silence newer events.
  await sql`
    UPDATE users SET prefs = jsonb_set(coalesce(prefs, '{}'::jsonb), '{importantOnlyUntil}',
      to_jsonb(CASE WHEN ${body.paused}::boolean THEN 'infinity'::timestamptz ELSE clock_timestamp() END))
    WHERE id = ${userId}
      AND coalesce(prefs ->> 'importantOnlyUntil' = 'infinity', false) <> ${body.paused}::boolean`;
  return Response.json({ paused: body.paused }, { headers });
}
