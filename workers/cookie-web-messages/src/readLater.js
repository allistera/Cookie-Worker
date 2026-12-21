import { visibleMail } from '../../../shared/commitments.js';
import { decodeCursor, encodeCursor, validId, validTimestamp } from '../../../shared/pagination.js';

const PAGE = 50;
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const invalid = (error) => reply({ error }, 400);

// The optional message filter lets Today mark its buttons without downloading
// the entire reading list. Neither view depends on the current label or date.
export async function listReadLater(sql, userId, params) {
  const ids = params.get('messages')?.split(',') ?? null;
  if (ids && (ids.length > 50 || !ids.every(validId))) return invalid('Invalid messages.');
  let cursor;
  try {
    cursor = decodeCursor(
      params.get('cursor'),
      (value) =>
        Array.isArray(value) &&
        value.length === 2 &&
        validTimestamp(value[0]) &&
        new Date(value[0]).toISOString() === value[0] &&
        validId(value[1]),
    );
  } catch {
    return invalid('Invalid cursor.');
  }
  const items = await sql`
    SELECT r.id, r.message_id AS "messageId", r.url, r.title, r.saved_at AS "savedAt",
           coalesce(nullif(m.from_name, ''), m.from_address) AS sender, m.subject
    FROM read_later r
    JOIN messages m ON m.id = r.message_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE r.user_id = ${userId} AND ${visibleMail(sql, userId)}
      ${ids ? sql`AND r.message_id = ANY(${ids}::uuid[])` : sql``}
      ${cursor ? sql`AND (r.saved_at, r.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql``}
    ORDER BY r.saved_at DESC, r.id DESC
    LIMIT ${PAGE + 1}
  `;
  const last = items[PAGE - 1];
  const nextCursor = items.length > PAGE ? encodeCursor([last.savedAt, last.id]) : null;
  return reply({ items: items.slice(0, PAGE), nextCursor });
}

// Store the link as a bookmark. The Worker never follows a sender's URL.
function articleUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href.length <= 8192 ? url.href : null;
  } catch {
    return null;
  }
}

export async function saveReadLater(sql, userId, input) {
  if (!validId(input?.messageId)) return invalid('Invalid message.');
  const url = input.url === undefined ? '' : articleUrl(input.url);
  if (url === null) return invalid('Invalid article URL.');
  const title = url ? input.title : '';
  if (typeof title !== 'string' || title.length > 500 || title.includes('\0'))
    return invalid('Invalid article title.');

  // A retry or a simultaneous save on another device returns the original
  // bookmark without moving it to the top of the list.
  const [item] = await sql`
    INSERT INTO read_later AS r (user_id, message_id, url, title)
    SELECT m.user_id, m.id, ${url}, ${title.trim()}
    FROM messages m LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.id = ${input.messageId} AND NOT m.is_sent AND ${visibleMail(sql, userId)}
    ON CONFLICT (message_id, md5(url)) DO UPDATE SET title = r.title
      WHERE r.user_id = excluded.user_id AND r.url = excluded.url
    RETURNING r.id, r.message_id AS "messageId", r.url, r.title, r.saved_at AS "savedAt"
  `;
  return item ? reply({ item }) : reply({ error: 'Newsletter unavailable.' }, 404);
}

export async function removeReadLater(sql, userId, id) {
  if (!validId(id)) return invalid('Invalid saved item.');
  await sql`DELETE FROM read_later WHERE user_id = ${userId} AND id = ${id}`;
  return new Response(null, { status: 204 });
}
