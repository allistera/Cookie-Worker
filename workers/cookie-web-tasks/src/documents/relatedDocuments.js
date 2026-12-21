import { Meilisearch } from 'meilisearch';
import { escapeFilter, meiliAvailable } from '../../../../shared/meili.js';
import { DOCUMENTS_INDEX } from '../../../../shared/meili/documents.js';
import { validId } from '../../../../shared/pagination.js';

// Look up an existing vector by id. No note text is sent to search on open.
// An unindexed note or unavailable index still gets the local matches below.
async function similarIds(env, userId, documentId, client) {
  if (!meiliAvailable(env)) return [];
  try {
    const search =
      client ??
      new Meilisearch({
        host: env.MEILISEARCH_URL,
        apiKey: env.MEILISEARCH_API_KEY,
        timeout: 1500,
      });
    const result = await search.index(DOCUMENTS_INDEX.name).searchSimilarDocuments({
      id: documentId,
      embedder: 'default',
      filter: `user_id = '${escapeFilter(userId)}'`,
      attributesToRetrieve: ['id'],
      limit: 16,
      rankingScoreThreshold: 0.75,
    });
    return result.hits.map((hit) => hit.id).filter(validId);
  } catch {
    return [];
  }
}

// A short lexical fallback covers recent saves before indexing catches up.
// Ignore everyday words and default titles. One word in body text is too
// weak, but a distinctive word shared by both titles can stand on its own.
const COMMON = new Set(
  `about after all also and any are back before been but can could daily did document does
   each first for from had has have here how into its just last like meeting more need new
   next not note notes now only other our out over page plan project see should some than
   that the their them then there these they this time today too untitled update was were
   what when where which who will with would you your`.split(/\s+/),
);

function words(text) {
  return new Set(
    (text.toLowerCase().match(/[\p{L}][\p{L}\p{M}\p{N}]+/gu) ?? []).filter(
      (word) => word.length >= 3 && word.length <= 40 && !COMMON.has(word),
    ),
  );
}

/** @param {any} source @param {any[]} rows @param {string[]} similar */
function rank(source, rows, similar) {
  const title = words(source.title);
  const text = words(source.text);
  const suggestions = [];
  for (const row of rows) {
    const sharedTags = source.tags.filter((tag) => row.tags.includes(tag));
    const otherTitle = words(row.title);
    const otherText = words(row.text);
    const common = [...text].filter((word) => otherText.has(word));
    const inTitles = common.filter((word) => title.has(word) && otherTitle.has(word));
    const strong = common.length >= 2 || inTitles.some((word) => word.length >= 6);
    const sharedTerms = strong ? [...new Set([...inTitles, ...common])].slice(0, 3) : [];
    const position = similar.indexOf(row.id);
    const score =
      (row.sharedTarget ? 5 : 0) +
      Math.min(3, sharedTags.length) * 3 +
      (strong ? Math.min(common.length, 4) + Math.min(inTitles.length, 2) : 0) +
      (position < 0 ? 0 : 3 - position / 8);
    if (!score) continue;
    suggestions.push({
      score,
      document: {
        documentId: row.id,
        title: row.title,
        emoji: row.emoji,
        sharedTags: sharedTags.slice(0, 2),
        sharedTerms,
        sharedTarget: row.sharedTarget,
      },
    });
  }
  // SQL gives a stable newest-first tie break.
  return suggestions
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((item) => item.document);
}

/**
 * GET /documents/related?document= — read-only suggestions across all folders.
 * Check ownership before using the source id and recheck every index hit
 * against the database. Existing links in either direction are connections
 * already, even if they fall outside the editor's visible backlinks.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @param {any} env
 * @param {any} [client]
 */
export async function getRelatedDocuments(sql, userId, url, env, client) {
  const id = (url.searchParams.get('document') ?? '').toLowerCase();
  if (!validId(id))
    return Response.json({ error: 'A valid document id is required' }, { status: 400 });
  const [source] = await sql`
    SELECT title, tags, left(content_text, 2048) AS text
    FROM documents WHERE id = ${id} AND user_id = ${userId}
  `;
  if (!source) return Response.json({ error: 'Document not found' }, { status: 404 });
  const similar = words(source.text).size ? await similarIds(env, userId, id, client) : [];

  // Bound the text read even for large workspaces. The tag and common
  // reference lookups run across the whole account, independently of recency.
  const rows = await sql`
    WITH shared AS (
      SELECT other.source_document_id AS id, min(other.target_type) AS kind
      FROM document_links mine
      JOIN document_links other USING (user_id, target_type, target_id)
      WHERE mine.user_id = ${userId} AND mine.source_document_id = ${id}
        AND other.source_document_id <> ${id}
      GROUP BY other.source_document_id
      ORDER BY count(*) DESC, other.source_document_id LIMIT 24
    ), candidates AS (
      SELECT id FROM shared
      UNION SELECT unnest(${similar}::uuid[])
      UNION (SELECT id FROM documents WHERE user_id = ${userId} AND tags && ${source.tags}::text[]
             ORDER BY updated_at DESC, id LIMIT 32)
      UNION (SELECT id FROM documents WHERE user_id = ${userId}
             ORDER BY updated_at DESC, id LIMIT 32)
    )
    SELECT d.id, d.title, d.emoji, d.tags, left(d.content_text, 2048) AS text,
           shared.kind AS "sharedTarget"
    FROM candidates JOIN documents d USING (id) LEFT JOIN shared USING (id)
    WHERE d.user_id = ${userId} AND d.id <> ${id}
      AND NOT EXISTS (
        SELECT 1 FROM document_links l
        WHERE l.user_id = ${userId} AND l.target_type = 'document'
          AND ((l.source_document_id = ${id} AND l.target_id = d.id::text)
            OR (l.source_document_id = d.id AND l.target_id = ${id}))
      )
    ORDER BY d.updated_at DESC, d.id
  `;
  return Response.json({ suggestions: rank(source, rows, similar) });
}
