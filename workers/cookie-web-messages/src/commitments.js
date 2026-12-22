import { scanCommitments, visibleMail } from '../../../shared/commitments.js';
import { normalizeEnrichmentSettings } from '../../../shared/enrichmentSettings.js';
import { validId } from '../../../shared/pagination.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function list(sql, userId) {
  const rows = await sql`
    SELECT c.id, c.status, c.quote, to_char(c.due_on, 'YYYY-MM-DD') AS "dueOn",
           c.completed_by IS NOT NULL AS "autoCompleted",
           (SELECT t.id FROM task_items t
            WHERE t.source_commitment_id = c.id AND t.user_id = c.user_id) AS "taskId",
           json_build_object('id', m.id, 'subject', m.subject, 'sent_at', m.sent_at,
             'from_name', m.from_name, 'from_address', m.from_address,
             'recipients', json_build_object('to', m.recipients->'to', 'cc', m.recipients->'cc'),
             'snippet', m.snippet, 'is_sent', m.is_sent, 'is_archived', m.is_archived,
             'is_unread', m.is_unread, 'is_starred', m.is_starred) AS message
    FROM commitments c JOIN messages m ON m.id = c.message_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE c.user_id = ${userId} AND ${visibleMail(sql, userId)}
    ORDER BY (c.status='open') DESC, CASE WHEN c.status='open' THEN c.due_on END,
             c.updated_at DESC, c.id
    LIMIT 500
  `;
  return reply({ commitments: rows });
}

export async function handleCommitments(request, sql, userId, apiKey) {
  if (request.method === 'GET') return list(sql, userId);
  if (request.method === 'POST') {
    if (!apiKey) return reply({ error: 'Commitment scanning is not configured.' }, 501);
    if (!(await allowRequest(sql, userId, 'commitments', { limit: 4, windowMs: 60000 }))) {
      return reply({ error: 'Too many refreshes. Try again in a minute.' }, 429);
    }
    const [user] =
      await sql`SELECT prefs -> 'enrichmentSettings' AS settings FROM users WHERE id = ${userId}`;
    const { model } = normalizeEnrichmentSettings(user?.settings);
    return reply(await scanCommitments(sql, userId, apiKey, model));
  }
  if (request.method !== 'PATCH') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST, PATCH' } });
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    const response = bodyErrorResponse(error);
    if (response) return response;
    throw error;
  }
  if (!validId(body?.id) || !['open', 'completed', 'dismissed'].includes(body.status)) {
    return reply({ error: 'Invalid commitment or status.' }, 400);
  }
  const [updated] = await sql`
    UPDATE commitments c SET status = ${body.status}, completed_by = NULL, updated_at = now()
    FROM messages m LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE c.id = ${body.id} AND c.user_id = ${userId} AND c.message_id = m.id
      AND ${visibleMail(sql, userId)}
    RETURNING c.id, c.status
  `;
  return updated ? reply(updated) : reply({ error: 'Commitment not found.' }, 404);
}
