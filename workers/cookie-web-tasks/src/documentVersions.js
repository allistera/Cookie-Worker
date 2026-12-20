// Document version history (migration 0139). A version is a snapshot of a
// document's *previous* title, emoji, colour and blocks, copied inside the
// transaction that overwrites them, so blocks never travel back over the wire.
//
// updateDocument (documents.js) decides when to capture: a content write that
// arrives after a 10-minute gap (the previous editing session ended), any
// write by a different kind of writer than the last one (an accepted AI
// proposal, the Cookie connector, a restore, or the owner after one of
// those), and an explicit "Name current version". Each version is labelled
// with the source of the edits that produced it, and retention is enforced
// here on every insert.

import { internalCaller } from '../../../shared/internal-identity.js';

/** @typedef {'you' | 'ai' | 'connector' | 'restore'} VersionSource */

/** @type {VersionSource[]} */
export const VERSION_SOURCES = ['you', 'ai', 'connector', 'restore'];

/**
 * Who is writing. A request that came through the `Internal` service binding
 * (cookie-mcp, and Automations through the same tool catalog) is the Cookie
 * connector whatever its body says; a browser cannot enter that scope. The
 * body may only claim `you` (the default) or `ai`; anything else is null so
 * the caller can answer 400.
 *
 * @param {any} body
 * @returns {'you' | 'ai' | 'connector' | null}
 */
export function resolveWriteSource(body) {
  if (internalCaller()) return 'connector';
  if (!Object.hasOwn(body ?? {}, 'source') || body.source === 'you') return 'you';
  if (body.source === 'ai') return 'ai';
  return null;
}

/**
 * Snapshot the previous state when this write comes from someone other than
 * the owner typing, when the previous write did (so the AI's or connector's
 * result is kept as its own version), or when the previous session ended.
 *
 * @param {{source: string, previousSource: string, sessionEnded: boolean}} state
 */
export function shouldCaptureVersion({ source, previousSource, sessionEnded }) {
  return source !== 'you' || previousSource !== 'you' || sessionEnded;
}

/**
 * Copies the document's current row into document_versions and prunes. Must
 * run inside the caller's transaction, after the row is locked FOR UPDATE.
 * A blank document (no title, no blocks: the create-then-PATCH flows) and a
 * state identical to the latest version are skipped unless `force` is set,
 * which only naming does.
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql<any>} sql
 * @param {string} userId
 * @param {string} documentId
 * @param {{name?: string | null, force?: boolean}} [options]
 * @returns {Promise<{id: string} & Record<string, any> | null>}
 */
export async function captureDocumentVersion(
  sql,
  userId,
  documentId,
  { name = null, force = false } = {},
) {
  const [version] = await sql`
    INSERT INTO document_versions
      (user_id, document_id, title, emoji, color, blocks, source, edited_at, name)
    SELECT d.user_id, d.id, d.title, d.emoji, d.color, d.blocks, d.content_source,
           COALESCE(d.content_updated_at, d.updated_at), ${name}::text
    FROM documents d
    WHERE d.id = ${documentId} AND d.user_id = ${userId}
      AND (${force}::boolean OR (
        NOT (d.blocks = '[]'::jsonb AND d.title = '')
        AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT v.title, v.emoji, v.color, v.blocks
            FROM document_versions v
            WHERE v.document_id = d.id
            ORDER BY v.edited_at DESC, v.id DESC
            LIMIT 1
          ) latest
          WHERE latest.title = d.title AND latest.emoji = d.emoji
            AND latest.color IS NOT DISTINCT FROM d.color
            AND latest.blocks = d.blocks
        )
      ))
    RETURNING id, document_id, title, emoji, color, source, name, edited_at
  `;
  if (!version) return null;
  await pruneDocumentVersions(sql, documentId);
  return /** @type {any} */ (version);
}

/**
 * Retention, per document: every version younger than 30 days; from 30 days
 * to a year only the latest of each UTC calendar day; nothing older. Named
 * versions are never deleted. (A named version can be its day's latest; the
 * earlier unnamed ones that day still go.)
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql<any>} sql
 * @param {string} documentId
 */
export function pruneDocumentVersions(sql, documentId) {
  return sql`
    DELETE FROM document_versions v
    USING (
      SELECT id, row_number() OVER (
               PARTITION BY (edited_at AT TIME ZONE 'UTC')::date
               ORDER BY edited_at DESC, id DESC) AS day_rank
      FROM document_versions
      WHERE document_id = ${documentId} AND edited_at < now() - interval '30 days'
    ) old
    WHERE v.id = old.id AND v.name IS NULL
      AND (v.edited_at < now() - interval '1 year' OR old.day_rank > 1)
  `;
}
