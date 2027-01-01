import { sniffFileType } from '../../../../shared/fileType.js';
import { readFormBody, bodyErrorResponse } from '../../../../shared/read-body.js';
// Uploaded files in the Documents tree. Metadata lives in document_files;
// bytes live in the private R2 bucket bound as FILES, keyed by
// <user_id>/<uuid> so a key never carries a client-supplied name. Both downloads
// and Document AI check ownership before reading the object.

import { cleanText, fetchOwnedFolder } from '../documents/documents.js';
import { containsPattern, searchText } from '../../../../shared/like-pattern.js';
import { validId } from '../../../../shared/pagination.js';
import { queueObjectCleanup } from './objectCleanup.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Multipart framing around the file itself; a declared body past this is
// refused before a byte is read.
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 255;
const UPLOAD_RATE_LIMIT = { limit: 60, windowMs: 60_000 };
export const FALLBACK_TYPE = 'application/octet-stream';
// The only types ever served inline: the sniffed set, nothing the client says.
// Task comment attachments (taskComments.js) are served by the same rule.
export const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
]);
// GIFs stay untouched so animation frames are preserved.
const THUMBNAIL_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const THUMBNAIL_EDGE = 320;
const THUMBNAIL_QUALITY = 82;

export { sniffFileType };

/**
 * RFC 6266 disposition with an ASCII fallback and an RFC 5987 UTF-8 name.
 * @param {string} name @param {boolean} inline
 */
export function contentDisposition(name, inline) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/gu, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** @param {string} type */
export function cleanMimeType(type) {
  const value = String(type ?? '')
    .trim()
    .toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(value) && value.length <= 127
    ? value
    : FALLBACK_TYPE;
}

/**
 * A file saved from an email attachment remembers that attachment and its
 * message (migration 0135). The message goes when its email is deleted for
 * good; the attachment's id stays, which is how a file is known to have come
 * from mail at all.
 *
 * Answers each row as the client sees it: without those two ids, and with
 * `source_email`, which is null for a file that came from no email,
 * `{deleted: true}` when its email is gone or in Trash, and otherwise the
 * email in enough detail to name it and open it. Reads the messages only when
 * a row has one.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {any[]} rows
 */
async function withSourceEmails(sql, userId, rows) {
  const ids = [...new Set(rows.map((row) => row.source_message_id).filter(Boolean))];
  const messages = ids.length
    ? await sql`
        SELECT m.id, m.subject, m.from_name, m.from_address,
               m.is_sent, m.is_unread, m.is_starred, m.is_archived,
               to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at,
               CASE WHEN m.is_sent
                    THEN CASE WHEN jsonb_typeof(m.recipients) = 'string'
                              THEN (m.recipients #>> '{}')::jsonb
                              ELSE m.recipients END -> 'to'
               END AS sent_to
        FROM messages m
        WHERE m.user_id = ${userId} AND m.id = ANY(${ids}::uuid[]) AND NOT m.is_deleted
      `
    : [];
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const message of messages) byId.set(message.id, message);
  return rows.map(
    ({ source_attachment_id: attachmentId, source_message_id: messageId, ...file }) => {
      if (!attachmentId) return { ...file, source_email: null };
      const message = byId.get(messageId);
      if (!message) return { ...file, source_email: { deleted: true } };
      return {
        ...file,
        source_email: {
          message_id: message.id,
          subject: message.subject ?? null,
          from_name: message.from_name ?? null,
          from_address: message.from_address ?? null,
          sent_to: (Array.isArray(message.sent_to) ? message.sent_to : [])
            .map((/** @type {any} */ entry) => ({
              name: entry?.name ? String(entry.name) : null,
              address: String(entry?.address ?? '').trim(),
            }))
            .filter((/** @type {{address: string}} */ entry) => entry.address),
          sent_at: message.sent_at ?? null,
          is_sent: Boolean(message.is_sent),
          is_unread: Boolean(message.is_unread),
          is_starred: Boolean(message.is_starred),
          is_archived: Boolean(message.is_archived),
        },
      };
    },
  );
}

// The most files one search answers with; `truncated` says when there were
// more, so the client can ask for a narrower search.
export const FILE_SEARCH_LIMIT = 100;
// The most files one folder list answers with. Same `truncated` flag as
// search, so a client can tell the folder holds more.
export const MAX_FOLDER_FILES = 500;

/**
 * GET /files?folder=<uuid|root> — the files of one folder, newest first, at
 * most MAX_FOLDER_FILES: `{ files, truncated }`.
 * GET /files?q=<words> — files matching the name or indexed content, in any
 * case, from every folder, newest first: `{ files, truncated }`. A search
 * looks at no folder in particular, so `q` with `folder` is refused.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {URL} url
 */
export async function listFiles(sql, userId, url) {
  const folder = url.searchParams.get('folder');
  if (folder && folder !== 'root' && !validId(folder)) {
    return Response.json({ error: 'Invalid folder' }, { status: 400 });
  }
  const search = containsPattern(url.searchParams.get('q'));
  if (search) {
    if (folder) {
      return Response.json({ error: 'q cannot be combined with folder' }, { status: 400 });
    }
    const rows = await sql`
      SELECT id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
             source_attachment_id, source_message_id
      FROM document_files
      WHERE user_id = ${userId} AND (
        name ILIKE ${search}
        OR EXISTS (
          SELECT FROM file_search_items i JOIN file_search_chunks c ON c.item_id = i.id
          WHERE i.file_id = document_files.id
            AND c.search @@ plainto_tsquery('simple', ${searchText(url.searchParams.get('q'))})
        )
      )
      ORDER BY created_at DESC, id DESC
      LIMIT ${FILE_SEARCH_LIMIT + 1}
    `;
    return Response.json({
      files: await withSourceEmails(sql, userId, rows.slice(0, FILE_SEARCH_LIMIT)),
      truncated: rows.length > FILE_SEARCH_LIMIT,
    });
  }
  const rows =
    folder && folder !== 'root'
      ? await sql`
          SELECT id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
             source_attachment_id, source_message_id
          FROM document_files
          WHERE user_id = ${userId} AND folder_id = ${folder}
          ORDER BY created_at DESC, id DESC
          LIMIT ${MAX_FOLDER_FILES + 1}
        `
      : await sql`
          SELECT id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
             source_attachment_id, source_message_id
          FROM document_files
          WHERE user_id = ${userId} AND folder_id IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT ${MAX_FOLDER_FILES + 1}
        `;
  return Response.json({
    files: await withSourceEmails(sql, userId, rows.slice(0, MAX_FOLDER_FILES)),
    truncated: rows.length > MAX_FOLDER_FILES,
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id */
export async function getFile(sql, userId, id) {
  const [file] = await sql`
    SELECT id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
             source_attachment_id, source_message_id
    FROM document_files
    WHERE id = ${id} AND user_id = ${userId}
  `;
  if (!file) return Response.json({ error: 'File not found' }, { status: 404 });
  const [answer] = await withSourceEmails(sql, userId, [file]);
  return Response.json({ file: answer });
}

/**
 * The copy of an email attachment already kept in a folder (null for the
 * top of Documents), if there is one.
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId @param {string} attachmentId @param {string | null} folderId
 */
function findSavedCopy(sql, userId, attachmentId, folderId) {
  return sql`
    SELECT id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
           source_attachment_id, source_message_id
    FROM document_files
    WHERE user_id = ${userId} AND source_attachment_id = ${attachmentId}
      AND folder_id IS NOT DISTINCT FROM ${folderId}::uuid
    LIMIT 1
  `;
}

/**
 * The answer to a save that would make a second copy: the copy already there.
 * @param {import('postgres').Sql} sql @param {string} userId @param {any} saved
 */
async function alreadySaved(sql, userId, saved) {
  const [file] = await withSourceEmails(sql, userId, [saved]);
  return Response.json({ error: 'Already saved there', file }, { status: 409 });
}

/**
 * POST /files — multipart with `file` and optional `folder`. The object is
 * written first; a failed row insert removes it again so nothing leaks.
 *
 * `source_attachment` is the id of the email attachment the file is a copy of
 * (Save to Documents). It must be an attachment of the caller's own mail, and
 * the same attachment is kept once per folder: a second save into the folder
 * answers 409 with the file already there, before a byte is stored.
 *
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{FILES?: R2Bucket}} env
 * @param {{allowRequest: (sql: import('postgres').Sql, userId: string, scope: string, policy: {limit: number, windowMs: number}) => Promise<boolean>}} deps
 */
export async function uploadFile(request, sql, userId, env, deps) {
  if (!env.FILES) {
    return Response.json({ error: 'File storage is not configured' }, { status: 503 });
  }
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES) {
    return Response.json({ error: 'File is larger than 25 MB' }, { status: 413 });
  }
  if (!(await deps.allowRequest(sql, userId, 'file-upload', UPLOAD_RATE_LIMIT))) {
    return Response.json({ error: 'Too many uploads, slow down' }, { status: 429 });
  }

  let form;
  try {
    form = await readFormBody(request, {
      maxBytes: MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES,
      fields: ['file', 'folder', 'source_attachment'],
    });
  } catch (error) {
    return (
      bodyErrorResponse(error) ??
      Response.json({ error: 'Invalid multipart body' }, { status: 400 })
    );
  }
  const file = form.get('file');
  if (!(file instanceof File)) {
    return Response.json({ error: 'No file provided' }, { status: 400 });
  }
  if (file.size > MAX_FILE_BYTES) {
    return Response.json({ error: 'File is larger than 25 MB' }, { status: 413 });
  }
  const folderField = form.get('folder');
  const folderId = typeof folderField === 'string' && folderField ? folderField : null;
  if (folderId !== null) {
    if (!validId(folderId)) return Response.json({ error: 'Invalid folder' }, { status: 400 });
    const [owned] = await fetchOwnedFolder(sql, userId, folderId);
    if (!owned) return Response.json({ error: 'Folder not found' }, { status: 404 });
  }

  const sourceField = form.get('source_attachment');
  const sourceAttachmentId = typeof sourceField === 'string' && sourceField ? sourceField : null;
  let sourceMessageId = null;
  if (sourceAttachmentId !== null) {
    if (!validId(sourceAttachmentId)) {
      return Response.json({ error: 'Invalid source attachment' }, { status: 400 });
    }
    const [attachment] = await sql`
      SELECT a.message_id
      FROM attachments a
      JOIN messages m ON m.id = a.message_id
      WHERE a.id = ${sourceAttachmentId} AND m.user_id = ${userId}
    `;
    if (!attachment) return Response.json({ error: 'Attachment not found' }, { status: 404 });
    sourceMessageId = attachment.message_id;
    // Refuse a second copy before any bytes are stored.
    const [saved] = await findSavedCopy(sql, userId, sourceAttachmentId, folderId);
    if (saved) return alreadySaved(sql, userId, saved);
  }

  const bytes = await file.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) {
    return Response.json({ error: 'File is larger than 25 MB' }, { status: 413 });
  }
  const name = cleanText(file.name, MAX_NAME_LENGTH) || 'Untitled';
  const mimeType = sniffFileType(bytes) ?? cleanMimeType(file.type);
  const objectKey = `${userId}/${crypto.randomUUID()}`;

  await queueObjectCleanup(sql, 'r2', objectKey, 24);
  await env.FILES.put(objectKey, bytes, { httpMetadata: { contentType: mimeType } });
  /** @param {import('postgres').Sql | import('postgres').TransactionSql} db */
  const insertRow = (db) => db`
    INSERT INTO document_files
      (user_id, folder_id, name, mime_type, size_bytes, object_key,
       source_attachment_id, source_message_id)
    VALUES (${userId}, ${folderId}, ${name}, ${mimeType}, ${bytes.byteLength}, ${objectKey},
            ${sourceAttachmentId}, ${sourceMessageId})
    RETURNING id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
           source_attachment_id, source_message_id
  `;
  let row;
  let landedFirst;
  try {
    if (sourceAttachmentId === null) {
      [row] = await insertRow(sql);
    } else {
      // The look above is not enough on its own: two saves of one attachment
      // that overlap both find nothing and would both store a row. A lock per
      // attachment, held until the row is committed, lets one save at a time
      // look again. A unique index would do it too, but it would also refuse
      // a move, and the delete of a folder, that brings two copies together.
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${userId}::text || ':' || ${sourceAttachmentId}::text)::bigint)`;
        [landedFirst] = await findSavedCopy(tx, userId, sourceAttachmentId, folderId);
        if (!landedFirst) [row] = await insertRow(tx);
      });
    }
  } catch (error) {
    await env.FILES.delete(objectKey).catch(() => undefined);
    console.log(
      JSON.stringify({
        event: 'file_upload_rejected',
        message: /** @type {Error} */ (error).message,
      }),
    );
    return Response.json({ error: 'Failed to store the file' }, { status: 500 });
  }
  if (landedFirst) {
    await env.FILES.delete(objectKey).catch(() => undefined);
    return alreadySaved(sql, userId, landedFirst);
  }
  console.log(JSON.stringify({ event: 'file_uploaded', file_id: row.id, size: bytes.byteLength }));
  // The row is stored: a failure from here on must not take its bytes away.
  const [stored] = await withSourceEmails(sql, userId, [row]);
  return Response.json({ file: stored }, { status: 201 });
}

/**
 * GET /files/:id/content[?thumbnail=1] — a user-initiated download or preview.
 * When `?thumbnail=1` is requested for a JPEG/PNG/WebP and the Images binding
 * is configured, returns a 320×320 WebP thumbnail; falls back to the original
 * object if transformation fails.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {string} id
 * @param {{FILES?: R2Bucket, IMAGES?: ImagesBinding}} env
 * @param {URL} [url]
 */
export async function getFileContent(sql, userId, id, env, url) {
  if (!env.FILES) {
    return Response.json({ error: 'File storage is not configured' }, { status: 503 });
  }
  const [file] = await sql`
    SELECT name, mime_type, object_key FROM document_files
    WHERE id = ${id} AND user_id = ${userId}
  `;
  if (!file) return Response.json({ error: 'File not found' }, { status: 404 });
  let object = await env.FILES.get(file.object_key);
  if (!object) {
    console.log(JSON.stringify({ event: 'file_object_missing', file_id: id }));
    return Response.json({ error: 'File not found' }, { status: 404 });
  }
  const mimeType = file.mime_type || FALLBACK_TYPE;
  const baseHeaders = {
    'Content-Disposition': contentDisposition(file.name, INLINE_TYPES.has(mimeType)),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (url?.searchParams.get('thumbnail') === '1' && env.IMAGES && THUMBNAIL_TYPES.has(mimeType)) {
    try {
      const transformed = await env.IMAGES.input(object.body)
        .transform({ width: THUMBNAIL_EDGE, height: THUMBNAIL_EDGE, fit: 'cover' })
        .output({ format: 'image/webp', quality: THUMBNAIL_QUALITY });
      return transformed.response({ headers: baseHeaders });
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'file_thumbnail_fallback',
          file_id: id,
          message: /** @type {Error} */ (error).message,
        }),
      );
      object = await env.FILES.get(file.object_key);
      if (!object) return Response.json({ error: 'File not found' }, { status: 404 });
    }
  }
  return new Response(object.body, {
    headers: {
      'Content-Type': mimeType,
      'Content-Length': String(object.size),
      ...baseHeaders,
    },
  });
}

/**
 * PATCH /files/:id — { name?, folder? }
 * @param {import('postgres').Sql} sql @param {string} userId @param {string} id @param {any} body
 */
export async function updateFile(sql, userId, id, body) {
  /** @type {{name?: string, folder_id?: string | null}} */
  const updates = {};
  if (body?.name !== undefined) {
    const name = cleanText(body.name, MAX_NAME_LENGTH);
    if (!name) return Response.json({ error: 'Name is required' }, { status: 400 });
    updates.name = name;
  }
  if (body && Object.hasOwn(body, 'folder')) {
    if (body.folder === null) {
      updates.folder_id = null;
    } else {
      if (!validId(body.folder)) return Response.json({ error: 'Invalid folder' }, { status: 400 });
      const [owned] = await fetchOwnedFolder(sql, userId, body.folder);
      if (!owned) return Response.json({ error: 'Folder not found' }, { status: 404 });
      updates.folder_id = body.folder;
    }
  }
  if (!Object.keys(updates).length) {
    return Response.json({ error: 'Nothing to update' }, { status: 400 });
  }
  const [file] = await sql`
    UPDATE document_files
    SET ${sql(updates)}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id, folder_id, name, mime_type, size_bytes, created_at, updated_at,
             source_attachment_id, source_message_id
  `;
  if (!file) return Response.json({ error: 'File not found' }, { status: 404 });
  const [answer] = await withSourceEmails(sql, userId, [file]);
  return Response.json({ file: answer });
}

/**
 * DELETE /files/:id — moves the metadata row into recycle_bin so the file can
 * be restored for 30 days. R2 bytes stay live until permanent removal or
 * expiry (objectCleanup checks recycle_bin before sweeping an object).
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {string} id
 */
export async function deleteFile(sql, userId, id) {
  const [file] = await sql`
    WITH removed AS (
      DELETE FROM document_files
      WHERE id = ${id} AND user_id = ${userId}
      RETURNING *
    ),
    archived AS (
      INSERT INTO recycle_bin (user_id, item_type, original_id, title, subtitle, object_key, payload)
      SELECT
        r.user_id,
        'file',
        r.id,
        r.name,
        COALESCE(
          (SELECT f.title FROM document_folders f WHERE f.id = r.folder_id AND f.user_id = r.user_id),
          'Documents'
        ),
        r.object_key,
        to_jsonb(r)
      FROM removed r
    )
    SELECT object_key FROM removed
  `;
  if (!file) return Response.json({ error: 'File not found' }, { status: 404 });
  return new Response(null, { status: 204 });
}
