import { validId } from '../../../shared/pagination.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';

const MAX_NOTE_LENGTH = 10_000;

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

const invalid = (error) => reply({ error }, 400);

// Postgres text cannot hold a NUL, which would otherwise fail the write.
const noteBody = (value) =>
  typeof value === 'string' ? value.replaceAll(String.fromCharCode(0), '').trim() : '';

function bodyProblem(body) {
  if (!body) return 'Write something in the note first.';
  if (body.length > MAX_NOTE_LENGTH) return `A note can be up to ${MAX_NOTE_LENGTH} characters.`;
  return null;
}

// messageId is null on a note about the whole conversation.
const noteColumns = (sql) => sql`
  n.id, n.message_id AS "messageId", n.body,
  n.created_at AS "createdAt", n.updated_at AS "updatedAt"
`;

// Every note on the conversation the message belongs to, so the reader asks
// once however many of its messages are noted.
async function list(sql, userId, messageId) {
  if (!validId(messageId)) return invalid('Invalid message.');
  const [message] = await sql`
    SELECT thread_id FROM messages WHERE id = ${messageId} AND user_id = ${userId}
  `;
  if (!message) return reply({ error: 'Message not found.' }, 404);
  const notes = await sql`
    SELECT ${noteColumns(sql)}
    FROM private_notes n
    WHERE n.user_id = ${userId} AND (
      n.thread_id = ${message.thread_id}
      OR n.message_id IN (
        SELECT id FROM messages WHERE thread_id = ${message.thread_id} AND user_id = ${userId}
      )
    )
    ORDER BY n.created_at, n.id
    LIMIT 500
  `;
  return reply({ notes });
}

async function create(sql, userId, input) {
  const { messageId, scope } = input ?? {};
  if (!validId(messageId)) return invalid('Invalid message.');
  if (scope !== 'message' && scope !== 'conversation') return invalid('Invalid note scope.');
  const body = noteBody(input.body);
  const problem = bodyProblem(body);
  if (problem) return invalid(problem);
  const whole = scope === 'conversation';
  const [note] = await sql`
    INSERT INTO private_notes AS n (user_id, thread_id, message_id, body)
    SELECT m.user_id,
           CASE WHEN ${whole}::boolean THEN m.thread_id END,
           CASE WHEN ${whole}::boolean THEN NULL ELSE m.id END,
           ${body}
    FROM messages m
    WHERE m.id = ${messageId} AND m.user_id = ${userId}
    RETURNING ${noteColumns(sql)}
  `;
  return note ? reply({ note }, 201) : reply({ error: 'Message not found.' }, 404);
}

async function update(sql, userId, input) {
  if (!validId(input?.id)) return invalid('Invalid note.');
  const body = noteBody(input.body);
  const problem = bodyProblem(body);
  if (problem) return invalid(problem);
  const [note] = await sql`
    UPDATE private_notes n SET body = ${body}, updated_at = now()
    WHERE n.id = ${input.id} AND n.user_id = ${userId}
    RETURNING ${noteColumns(sql)}
  `;
  return note ? reply({ note }) : reply({ error: 'Note not found.' }, 404);
}

async function remove(sql, userId, id) {
  if (!validId(id)) return invalid('Invalid note.');
  // Deleting a note that is already gone is what was asked for.
  await sql`DELETE FROM private_notes WHERE id = ${id} AND user_id = ${userId}`;
  return new Response(null, { status: 204 });
}

/**
 * /messages/notes: GET ?messageId= lists the conversation's notes, POST adds
 * one, PATCH rewrites one and DELETE ?id= removes one. Every query is scoped
 * to the signed-in owner.
 *
 * @param {Request} request
 * @param {any} sql
 * @param {string} userId
 */
export async function handlePrivateNotes(request, sql, userId) {
  const params = new URL(request.url).searchParams;
  if (request.method === 'GET') return list(sql, userId, params.get('messageId'));
  if (request.method === 'DELETE') return remove(sql, userId, params.get('id'));
  if (request.method !== 'POST' && request.method !== 'PATCH') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST, PATCH, DELETE' } });
  }
  let input;
  try {
    input = await readJsonBody(request);
  } catch (error) {
    const response = bodyErrorResponse(error);
    if (response) return response;
    throw error;
  }
  return request.method === 'POST' ? create(sql, userId, input) : update(sql, userId, input);
}
