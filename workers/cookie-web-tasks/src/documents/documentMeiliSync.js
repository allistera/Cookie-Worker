import { DOCUMENTS_INDEX } from '../../../../shared/meili/documents.js';
import {
  addDocuments as addDocumentsDefault,
  deleteDocuments as deleteDocumentsDefault,
  meiliAvailable,
} from '../../../../shared/meili.js';

/**
 * Best-effort push of one document. Mirrors mail-app-ingest's syncMessageToMeili:
 * reads the authoritative row and pushes it, and never throws — a document save
 * must not fail because search indexing did. A miss is repaired by the drift
 * sweep, which is what search_indexed_at exists for.
 *
 * Deferred, the request's queue runs one job per document however many
 * times a request saved it, alongside the other jobs rather than after them,
 * so each push still waits for its task and stamps search_indexed_at.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} env
 * @param {string} documentId
 * @param {{addDocuments?: Function, waitForTask?: boolean}} [deps]
 */
export async function syncDocumentToMeili(sql, env, documentId, deps = {}) {
  if (env?.deferSearchSync) {
    env.deferSearchSync(
      (/** @type {import('postgres').Sql} */ freshSql) =>
        syncDocumentToMeili(freshSql, { ...env, deferSearchSync: undefined }, documentId, deps),
      `document:${documentId}`,
    );
    return;
  }
  if (!meiliAvailable(env)) return;
  const addDocs = deps.addDocuments ?? addDocumentsDefault;
  const waitForTask = deps.waitForTask ?? true;

  try {
    const [row] = await sql`
      SELECT d.id, d.xmin::text AS row_version, d.user_id, d.title, d.content_text, d.tags, d.starred, d.updated_at
      FROM documents d
      WHERE d.id = ${documentId}
    `;
    if (!row) return;
    await addDocs(env, DOCUMENTS_INDEX, [row], undefined, { waitForTask });
    if (!waitForTask) return;
    await sql`UPDATE documents SET search_indexed_at = CASE WHEN xmin::text = ${row.row_version}
      THEN now() ELSE NULL END WHERE id = ${documentId}`;
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'document_meili_sync_failed',
        document_id: documentId,
        message: /** @type {Error} */ (error).message,
      }),
    );
  }
}

/**
 * @param {any} env
 * @param {string} documentId
 * @param {{deleteDocuments?: Function}} [deps]
 */
export async function removeDocumentFromMeili(env, documentId, deps = {}) {
  if (env?.deferSearchSync) {
    env.deferSearchSync(
      () => removeDocumentFromMeili({ ...env, deferSearchSync: undefined }, documentId, deps),
      `document-remove:${documentId}`,
    );
    return;
  }
  if (!meiliAvailable(env)) return;
  const removeDocs = deps.deleteDocuments ?? deleteDocumentsDefault;

  try {
    await removeDocs(env, DOCUMENTS_INDEX, [documentId]);
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'document_meili_delete_failed',
        document_id: documentId,
        message: /** @type {Error} */ (error).message,
      }),
    );
  }
}
