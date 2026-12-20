import { extractDocumentLinks } from '../../../../shared/documentLinks.js';

/**
 * Replaces a document's rows in document_links with the Cookie links found
 * in `blocks`, writing nothing when the stored rows already match. Run it inside the same transaction as the blocks write, and
 * pass blocks that came out of normalizeBlocks: the extractor only reads the
 * anchors the sanitiser writes. Links to the document itself are dropped.
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql<any>} sql
 * @param {string} userId
 * @param {string} documentId
 * @param {unknown[]} blocks
 * @param {{ isNew?: boolean }} [options] `isNew` skips the read for a row
 *   that was just inserted and so has nothing stored.
 */
export async function replaceDocumentLinks(sql, userId, documentId, blocks, options = {}) {
  const links = extractDocumentLinks(blocks, { excludeDocumentId: documentId });
  /** @param {{ type?: string, target_type?: string, id?: string, target_id?: string, date?: string | null, target_date?: string | null }} link */
  const key = (link) =>
    `${link.type ?? link.target_type}|${link.id ?? link.target_id}|${link.date ?? link.target_date ?? ''}`;
  if (!options.isNew) {
    const stored = await sql`
      SELECT target_type, target_id, target_date FROM document_links
      WHERE source_document_id = ${documentId}
    `;
    const storedKeys = new Set(stored.map(key));
    const newKeys = new Set(links.map(key));
    if (storedKeys.size === newKeys.size && [...newKeys].every((k) => storedKeys.has(k))) return;
    await sql`DELETE FROM document_links WHERE source_document_id = ${documentId}`;
  }
  if (!links.length) return;
  await sql`
    INSERT INTO document_links (user_id, source_document_id, target_type, target_id, target_date)
    SELECT ${userId}, ${documentId}, t.target_type, t.target_id, t.target_date
    FROM unnest(
      ${sql.array(links.map((link) => link.type))}::text[],
      ${sql.array(links.map((link) => link.id))}::text[],
      ${sql.array(links.map((link) => link.date))}::text[]
    ) AS t(target_type, target_id, target_date)
  `;
}
