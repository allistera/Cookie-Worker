import { validId } from '../../../../shared/pagination.js';

const TYPES = ['document', 'email', 'task', 'event'];
const MAX_MENTIONS = 50;
const MAX_ID_LENGTH = 512;

/** @param {string} error */
const bad = (error) => Response.json({ error }, { status: 400 });

/**
 * GET /documents/links?type=&id= — the owner's documents that link to one
 * target, newest first. Document and email ids are stored lowercase (the
 * link parser lowercases them), so the query id is lowercased to match; an
 * event id is matched exactly, so a link to one occurrence never shows up on
 * another.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function getDocumentMentions(sql, userId, url) {
  const type = url.searchParams.get('type') ?? '';
  let id = url.searchParams.get('id') ?? '';
  if (!TYPES.includes(type)) return bad('type must be document, email, task or event');
  if (!id || id.length > MAX_ID_LENGTH) return bad('id is required');
  if (type === 'document' || type === 'email') {
    if (!validId(id)) return bad('A valid id is required');
    id = id.toLowerCase();
  }
  const mentions = await sql`
    SELECT d.id AS "documentId", d.title, d.emoji, d.updated_at AS "updatedAt"
    FROM document_links l
    JOIN documents d ON d.id = l.source_document_id
    WHERE l.user_id = ${userId}
      AND d.user_id = ${userId}
      AND l.target_type = ${type}
      AND l.target_id = ${id}
    ORDER BY d.updated_at DESC
    LIMIT ${MAX_MENTIONS}
  `;
  return Response.json({ mentions });
}

/**
 * Ids that exist, as a Set, for one type. Ids that cannot be a uuid never
 * reach the ::uuid[] cast; they simply do not exist.
 *
 * @param {string[]} ids
 */
const castable = (ids) => [...new Set(ids.filter(validId))];

/**
 * GET /documents/links?document= — what one document links to, with whether
 * each target still exists. A Google event (`google:` ids, with an optional
 * `@day` suffix for multi-day events) lives outside the database, so it is
 * reported as existing. A Cookie recurring occurrence `<uuid>:<date>` exists
 * while its base event does.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function getDocumentOutgoingLinks(sql, userId, url) {
  const documentId = (url.searchParams.get('document') ?? '').toLowerCase();
  if (!validId(documentId)) return bad('A valid document id is required');

  const [owned] = await sql`
    SELECT id FROM documents WHERE id = ${documentId} AND user_id = ${userId}
  `;
  if (!owned) return Response.json({ error: 'Document not found' }, { status: 404 });

  const rows = await sql`
    SELECT target_type AS type, target_id AS id, target_date AS date
    FROM document_links
    WHERE source_document_id = ${documentId} AND user_id = ${userId}
    ORDER BY created_at, target_type, target_id
  `;

  /** @param {string} type */
  const idsOf = (type) =>
    rows
      .filter((row) => row.type === type)
      .map((/** @type {any} */ row) => /** @type {string} */ (row.id));
  /** @param {string} id */
  const eventBase = (id) => id.split(':')[0].toLowerCase();

  const documentIds = castable(idsOf('document'));
  const emailIds = castable(idsOf('email'));
  const taskIds = castable(idsOf('task'));
  const eventIds = castable(
    idsOf('event')
      .filter((id) => !id.startsWith('google:'))
      .map(eventBase),
  );

  const existingDocuments = new Set();
  const existingEmails = new Set();
  /** @type {Map<string, string | null>} */
  const tasks = new Map();
  const existingEvents = new Set();

  if (documentIds.length || emailIds.length || taskIds.length || eventIds.length) {
    const found = await sql`
      SELECT 'document' AS type, id, NULL::uuid AS "projectId"
      FROM documents
      WHERE user_id = ${userId} AND id = ANY(${documentIds}::uuid[])
      UNION ALL
      SELECT 'email' AS type, id, NULL::uuid AS "projectId"
      FROM messages
      WHERE user_id = ${userId} AND id = ANY(${emailIds}::uuid[]) AND NOT is_deleted
      UNION ALL
      SELECT 'task' AS type, id, project_id AS "projectId"
      FROM task_items
      WHERE user_id = ${userId} AND id = ANY(${taskIds}::uuid[])
      UNION ALL
      SELECT 'event' AS type, id, NULL::uuid AS "projectId"
      FROM calendar_events
      WHERE user_id = ${userId} AND id = ANY(${eventIds}::uuid[])
    `;
    for (const row of found) {
      if (row.type === 'document') existingDocuments.add(row.id);
      else if (row.type === 'email') existingEmails.add(row.id);
      else if (row.type === 'task') tasks.set(row.id, row.projectId ?? null);
      else if (row.type === 'event') existingEvents.add(row.id);
    }
  }

  const links = rows.map((/** @type {any} */ row) => {
    const { type, id } = row;
    /** @type {string | null} */
    let projectId = null;
    let exists;
    if (type === 'document') exists = existingDocuments.has(id);
    else if (type === 'email') exists = existingEmails.has(id);
    else if (type === 'task') {
      exists = tasks.has(id);
      projectId = tasks.get(id) ?? null;
    } else exists = id.startsWith('google:') || existingEvents.has(eventBase(id));
    return { type, id, date: row.date ?? null, exists, projectId };
  });
  return Response.json({ links });
}
