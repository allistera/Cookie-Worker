// Mail attachments: the list a message carries (fetchMessageAttachments) and
// the bytes under the sender's own filename (GET /messages/attachment-content).
// Every read is ownership-checked through the attachment's message.

import { validId } from '../../../shared/pagination.js';
import { isTransientDbError } from '../../../shared/transient-db.js';

/**
 * A message's attachments, ordered by filename. The storage
 * reference never leaves the server; the client only learns whether the
 * ownership-checked download endpoint has a file to return. messageId
 * ownership is already verified by the caller before this runs.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} messageId
 */
export function fetchMessageAttachments(sql, messageId) {
  return sql`
    SELECT id, filename, content_type, size_bytes, blob_url,
      (blob_url IS NOT NULL) AS downloadable
    FROM attachments
    WHERE message_id = ${messageId}
    ORDER BY filename
  `;
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} id
 * @param {string} userId
 */
function fetchOwnedAttachment(sql, id, userId) {
  return sql`
    SELECT a.filename, a.content_type, a.blob_url
    FROM attachments a
    JOIN messages m ON m.id = a.message_id
    WHERE a.id = ${id} AND m.user_id = ${userId}
  `;
}

/** @param {Response} response */
function noStore(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  return new Response(response.body, { status: response.status, headers });
}

/**
 * RFC 6266 disposition with an ASCII fallback and an RFC 5987 UTF-8 name, so
 * a file saved from the response keeps the name the sender gave it.
 * @param {string} name
 */
function attachmentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/gu, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * GET /messages/attachment-content?id=<uuid> — the attachment's bytes.
 *
 * Object keys carry no sender data (mail-attachments/<hash>/<index>), so the
 * response names the file from the attachment's row.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 * @param {(reference: string) => Promise<{stream: ReadableStream<Uint8Array> | null} | null>} readBlob
 */
export async function getAttachmentContent(sql, userId, id, readBlob) {
  if (!id || !validId(id)) {
    return noStore(Response.json({ error: 'A valid attachment id is required' }, { status: 400 }));
  }

  try {
    const rows = await fetchOwnedAttachment(sql, id, userId);
    const attachment = rows[0];
    const blob = attachment?.blob_url ? await readBlob(attachment.blob_url) : null;
    if (!blob?.stream) {
      return noStore(Response.json({ error: 'Attachment is not available' }, { status: 404 }));
    }

    return new Response(blob.stream, {
      headers: {
        'Content-Type': attachment.content_type || 'application/octet-stream',
        'Content-Disposition': attachmentDisposition(attachment.filename || 'attachment'),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (isTransientDbError(error)) throw error;
    console.log(
      JSON.stringify({
        event: 'attachment_download_failed',
        message: /** @type {Error} */ (error).message,
      }),
    );
    return noStore(Response.json({ error: 'Failed to read attachment' }, { status: 500 }));
  }
}
