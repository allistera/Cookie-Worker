// File text stays in PostgreSQL. Join back to the source even for a
// previously indexed item so that a move to Trash takes effect immediately.
const NOISE = new Set(
  'a an and are as at be by can could did do does for from give has have how i in into is it list me my of on or our please show tell that the this to was were what when where which who why will with would you your find search look up according say says said about mention mentions contain contains read document documents file files pdf word doc docx emailed email attachment attachments attached uploaded'.split(
    ' ',
  ),
);

/** @param {string} question */
function topicQuery(question) {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = words.filter((word) => word.length > 1 && word.length <= 80 && !NOISE.has(word));
  // Quoting each term keeps search syntax out of the model's natural-language query.
  return [...new Set(terms)]
    .slice(0, 12)
    .map((term) => `"${term}"`)
    .join(' OR ');
}

/**
 * One best passage per file. Use a single query for both sources, retaining
 * literal phrase matches in Search and ranking topic words for the assistant.
 * @param {import('postgres').Sql} sql
 * @param {string} userId @param {string} text
 * @param {{assistant?:boolean,mailOnly?:boolean}} [options]
 */
export async function searchFiles(sql, userId, text, { assistant = false, mailOnly = false } = {}) {
  const query = assistant ? topicQuery(text) : text;
  if (!query) return [];
  const rows = await sql`
    WITH terms AS (SELECT websearch_to_tsquery('simple', ${query}) AS q),
    matches AS (
      SELECT s.id, s.file_id, s.attachment_id, s.message_id, s.name, s.created_at,
             c.chunk_id, ts_rank_cd(c.search,t.q) AS score
        FROM file_search_sources s
        JOIN file_search_chunks c ON c.item_id=s.id CROSS JOIN terms t
       WHERE s.user_id=${userId} AND (NOT ${mailOnly} OR s.message_id IS NOT NULL)
         AND querytree(t.q) <> 'T' AND c.search @@ t.q
      UNION ALL
      SELECT s.id, s.file_id, s.attachment_id, s.message_id, s.name, s.created_at,
             first_chunk.chunk_id, 0::real AS score
        FROM file_search_sources s CROSS JOIN terms t
        LEFT JOIN LATERAL (
          SELECT chunk_id FROM file_search_chunks
           WHERE item_id=s.id ORDER BY chunk_id LIMIT 1
        ) first_chunk ON true
       WHERE s.user_id=${userId} AND (NOT ${mailOnly} OR s.message_id IS NOT NULL)
         AND querytree(t.q) <> 'T'
         AND to_tsvector('simple',s.name || ' ' || translate(s.name,'._-','   ')) @@ t.q
    ), best AS (
      SELECT DISTINCT ON (id) * FROM matches
       ORDER BY id, score DESC, chunk_id
    )
    SELECT coalesce(file_id,attachment_id) AS id, message_id, name, page_number,
           ts_headline('simple',content,t.q,
             ${assistant ? 'StartSel="", StopSel="", MinWords=60, MaxWords=120' : 'StartSel="", StopSel="", MinWords=12, MaxWords=32'}) AS snippet
      FROM best LEFT JOIN file_search_chunks USING (chunk_id) CROSS JOIN terms t
     ORDER BY score DESC, created_at DESC, id LIMIT ${assistant ? 5 : 500}
  `;
  return rows.map((row) => ({
    type: 'file',
    id: row.id,
    messageId: row.message_id,
    title: (row.name || 'Untitled file').slice(0, 255),
    page: row.page_number,
    snippet: (row.snippet ?? '').slice(0, assistant ? 1200 : 360),
  }));
}
