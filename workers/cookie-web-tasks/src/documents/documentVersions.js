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

import { internalCaller } from '../../../../shared/internal-identity.js';
import { validId } from '../../../../shared/pagination.js';
// documents.js imports this module too. The cycle is safe: neither side uses
// the other's exports while the modules load, only inside handlers.
import { updateDocument } from './documents.js';

/** @typedef {'you' | 'ai' | 'connector' | 'restore'} VersionSource */

/** @type {VersionSource[]} */
export const VERSION_SOURCES = ['you', 'ai', 'connector', 'restore'];
// What a request body may claim; the connector and restore are decided here.
const BODY_SOURCES = VERSION_SOURCES.slice(0, 2);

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
  if (!Object.hasOwn(body ?? {}, 'source')) return 'you';
  return BODY_SOURCES.includes(body.source) ? /** @type {'you' | 'ai'} */ (body.source) : null;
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
 * A blank state is skipped: no blocks, no second tab, and either no title or
 * a body never edited since creation (content written in the same statement as created_at,
 * as createDocument does). That is the create-then-PATCH flows of the AI
 * document, the Cookie connector and Daily note seeding, which create a titled
 * empty document and fill it at once; restoring that would blank the
 * document. A state identical to the latest version is skipped too. `force`,
 * which only naming uses, drops both guards.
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
      (user_id, document_id, title, emoji, color, blocks, tabs, source, edited_at, name)
    SELECT d.user_id, d.id, d.title, d.emoji, d.color, d.blocks, d.tabs, d.content_source,
           COALESCE(d.content_updated_at, d.updated_at), ${name}::text
    FROM documents d
    WHERE d.id = ${documentId} AND d.user_id = ${userId}
      AND (${force}::boolean OR (
        NOT (d.blocks = '[]'::jsonb AND jsonb_array_length(d.tabs) <= 1 AND (
          d.title = ''
          OR COALESCE(d.content_updated_at, d.updated_at) = d.created_at
        ))
        AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT v.title, v.emoji, v.color, v.blocks, v.tabs
            FROM document_versions v
            WHERE v.document_id = d.id
            ORDER BY v.edited_at DESC, v.id DESC
            LIMIT 1
          ) latest
          WHERE latest.title = d.title AND latest.emoji = d.emoji
            AND latest.color IS NOT DISTINCT FROM d.color
            AND latest.blocks = d.blocks
            AND latest.tabs = d.tabs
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

const MAX_NAME_LENGTH = 100;

/** @param {string} error @param {number} status */
const fail = (error, status) => Response.json({ error }, { status });
const documentNotFound = () => fail('Document not found', 404);
const versionNotFound = () => fail('Version not found', 404);
const nameRequired = () => fail('A name of 1 to 100 characters is required', 400);

/**
 * A version name after trimming: a string of 1–100 characters, '' when blank
 * (the caller decides whether blank clears or is refused), or null when it is
 * not a string or too long.
 *
 * @param {any} value
 */
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  // Code points, like the char_length CHECK on document_versions.name.
  return [...name].length > MAX_NAME_LENGTH ? null : name;
}

/**
 * GET /documents/versions?document=<id> — the document's versions, newest
 * first, without blocks (no paging: retention bounds the list, and the newest
 * 1000 are plenty for a connector-heavy document); ?id=<versionId> — one version with its blocks. Both
 * are scoped to the caller: another user's id is a 404, like a missing one.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function getDocumentVersions(sql, userId, url) {
  const documentId = url.searchParams.get('document');
  const id = url.searchParams.get('id');
  if ((documentId === null) === (id === null) || !validId(documentId ?? id)) {
    return fail('Pass document or id', 400);
  }

  if (id !== null) {
    const [version] = await sql`
      SELECT v.id, v.document_id, v.title, v.emoji, v.color, v.source, v.name, v.edited_at,
             v.blocks, v.tabs
      FROM document_versions v
      WHERE v.id = ${id} AND v.user_id = ${userId}
    `;
    if (!version) return versionNotFound();
    return Response.json({ version });
  }

  const [result] = await sql`
    WITH owned AS (
      SELECT d.id FROM documents d WHERE d.id = ${documentId} AND d.user_id = ${userId}
    ),
    version_rows AS (
      SELECT v.id, v.document_id, v.title, v.emoji, v.color, v.source, v.name,
             to_char(v.edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS edited_at
      FROM document_versions v
      WHERE v.document_id = ${documentId} AND v.user_id = ${userId}
      ORDER BY v.edited_at DESC, v.id DESC
      LIMIT 1000
    )
    SELECT
      EXISTS (SELECT 1 FROM owned) AS owned,
      COALESCE((SELECT json_agg(version_rows) FROM version_rows), '[]'::json) AS versions
  `;
  if (!result?.owned) return documentNotFound();
  return Response.json({ versions: result.versions ?? [] });
}

/**
 * POST /documents/versions {document, name} — "Name current version". When
 * the latest version already holds the current state and has no name, that
 * row is named instead of saving a duplicate; otherwise the current state is
 * saved with the name, even if it is blank or equal to an older version.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function nameDocumentVersion(sql, userId, body) {
  const documentId = body?.document;
  if (!validId(documentId)) return documentNotFound();
  const name = cleanName(body.name);
  if (!name) return nameRequired();

  const version = await sql.begin(
    async (/** @type {import('postgres').TransactionSql<any>} */ sql) => {
      const [locked] = await sql`
        SELECT d.id FROM documents d
        WHERE d.id = ${documentId} AND d.user_id = ${userId}
        FOR UPDATE
      `;
      if (!locked) return null;
      const [renamed] = await sql`
        UPDATE document_versions v
        SET name = ${name}
        FROM documents d
        WHERE d.id = ${documentId} AND d.user_id = ${userId}
          AND v.id = (
            SELECT latest.id FROM document_versions latest
            WHERE latest.document_id = d.id
            ORDER BY latest.edited_at DESC, latest.id DESC
            LIMIT 1
          )
          AND v.name IS NULL
          AND v.title = d.title AND v.emoji = d.emoji
          AND v.color IS NOT DISTINCT FROM d.color
          AND v.blocks = d.blocks
          AND v.tabs = d.tabs
        RETURNING v.id, v.document_id, v.title, v.emoji, v.color, v.source, v.name, v.edited_at
      `;
      if (renamed) return renamed;
      return captureDocumentVersion(sql, userId, documentId, { name, force: true });
    },
  );
  if (!version) return documentNotFound();
  return Response.json({ version }, { status: 201 });
}

/**
 * PATCH /documents/versions {id, name} — rename a version; null or a blank
 * name clears it (an unnamed version is subject to retention again).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function renameDocumentVersion(sql, userId, body) {
  if (!validId(body?.id)) return versionNotFound();
  if (!Object.hasOwn(body, 'name')) return nameRequired();
  const cleaned = body.name === null ? '' : cleanName(body.name);
  if (cleaned === null) return nameRequired();
  const name = cleaned || null;
  const [version] = await sql`
    UPDATE document_versions v
    SET name = ${name}
    WHERE v.id = ${body.id} AND v.user_id = ${userId}
    RETURNING v.id, v.document_id, v.title, v.emoji, v.color, v.source, v.name, v.edited_at
  `;
  if (!version) return versionNotFound();
  return Response.json({ version });
}

/**
 * POST /documents/versions/restore {id} — writes the version's title, emoji,
 * colour and blocks back through updateDocument with source `restore`, so the
 * current state is snapshotted first (whatever the gap) and the normal write
 * path runs: normalizeBlocks, content_text, the Daily note event sync, the
 * link index, Meilisearch and the workspace revision trigger. No updatedAt
 * guard: anything another tab wrote is itself in the pre-restore snapshot.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./documents.js').DocumentsDeps} deps
 * @param {any} env
 */
export async function restoreDocumentVersion(sql, userId, body, deps, env) {
  if (!validId(body?.id)) return fail('A valid id is required', 400);
  const [version] = await sql`
    SELECT v.document_id, v.title, v.emoji, v.color, v.blocks, v.tabs
    FROM document_versions v
    WHERE v.id = ${body.id} AND v.user_id = ${userId} AND v.document_id IS NOT NULL
  `;
  if (!version) return versionNotFound();
  /** @type {any[] | null} */
  let normalizedBlocks = null;
  /** @type {any[] | null} */
  let normalizedTabs = null;
  const patch = {
    id: version.document_id,
    title: version.title,
    emoji: version.emoji,
    color: version.color,
    blocks: version.blocks,
    ...(version.tabs !== undefined ? { tabs: version.tabs } : {}),
  };
  const response = await updateDocument(sql, userId, patch, deps, env, {
    source: 'restore',
    onNormalizedBlocks: (blocks) => {
      normalizedBlocks = blocks;
    },
    onNormalizedTabs: (tabs) => {
      normalizedTabs = tabs;
    },
  });
  if (!response.ok) return response;
  const { document } = await response.json();
  return Response.json({
    document: {
      ...document,
      blocks: normalizedBlocks ?? [],
      ...(normalizedTabs !== null ? { tabs: normalizedTabs } : {}),
    },
  });
}
