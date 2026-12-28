import { validId } from '../../../shared/pagination.js';
import { expandEventsPage } from '../../../shared/recurrence.js';

const KINDS = new Set(['email', 'document', 'task', 'event', 'file', 'attachment']);

/** @typedef {{kind:string, id:string}} Reference */

/** @param {any} items @returns {Reference[] | null} */
export function references(items) {
  if (!Array.isArray(items) || items.length > 200) return null;
  const seen = new Set();
  const refs = [];
  for (const item of items) {
    if (!KINDS.has(item?.kind) || typeof item.id !== 'string') return null;
    const id = item.id.toLowerCase();
    const key = item.kind + ':' + id;
    const base = item.kind === 'event' ? id.replace(/:\d{4}-\d{2}-\d{2}$/, '') : id;
    if (!validId(base) || seen.has(key)) return null;
    seen.add(key);
    refs.push({ kind: item.kind, id });
  }
  return refs;
}

// Never accept display fields, excerpts, or a parent message ID from the client.
// A missing or newly inaccessible item stays removable but has no AI context.
/**
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {Reference[]} refs @param {string} [question]
 */
export async function resolveItems(sql, userId, refs, question = '') {
  if (!refs.length) return [];
  const ids = (kind) => refs.filter((ref) => ref.kind === kind).map((ref) => ref.id.split(':')[0]);
  const length = question ? Math.min(6000, Math.floor(60000 / refs.length)) : 0;
  const terms = (question.match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 20).join(' OR ');
  const rows = await sql`
    WITH sources AS (
      SELECT 'email' AS kind, m.id, COALESCE(NULLIF(m.subject,''),'(no subject)') AS title,
        jsonb_build_object('sender',COALESCE(NULLIF(m.from_name,''),m.from_address),'sentAt',m.sent_at) AS meta,
        left(m.body_text,${length}) AS excerpt
      FROM messages m LEFT JOIN message_ai ai ON ai.message_id=m.id
      WHERE m.user_id=${userId} AND m.id=ANY(${ids('email')}::uuid[])
        AND NOT m.is_deleted AND m.screening_status='allowed' AND COALESCE(ai.spam_verdict,'inbox') <> 'spam'
      UNION ALL
      SELECT 'document',id,COALESCE(NULLIF(title,''),'Untitled'),
        jsonb_build_object('updatedAt',updated_at),left(content_text,${length})
      FROM documents WHERE user_id=${userId} AND id=ANY(${ids('document')}::uuid[])
      UNION ALL
      SELECT 'task',t.id,t.content,
        jsonb_build_object('projectId',t.project_id,'projectName',COALESCE(p.name,'Inbox'),
          'dueDate',t.due_date,'completedAt',t.completed_at),
        left(t.description,${length})
      FROM task_items t LEFT JOIN task_projects p ON p.id=t.project_id AND p.user_id=t.user_id
      WHERE t.user_id=${userId} AND t.id=ANY(${ids('task')}::uuid[]) AND t.kind='task'
      UNION ALL
      SELECT 'event',id,title,
        jsonb_build_object('date',event_date,'start',start_time,'duration',duration_minutes,
          'allDay',all_day,'location',location,'recurrenceRule',recurrence_rule,'excludedDates',excluded_dates),
        left(description,${length})
      FROM calendar_events WHERE user_id=${userId} AND id=ANY(${ids('event')}::uuid[])
      UNION ALL
      SELECT 'file',id,name,'{}'::jsonb,NULL
      FROM document_files WHERE user_id=${userId} AND id=ANY(${ids('file')}::uuid[])
      UNION ALL
      SELECT 'attachment',a.id,COALESCE(a.filename,'Attachment'),
        jsonb_build_object('messageId',m.id),NULL
      FROM attachments a JOIN messages m ON m.id=a.message_id
      LEFT JOIN message_ai ai ON ai.message_id=m.id
      WHERE m.user_id=${userId} AND a.id=ANY(${ids('attachment')}::uuid[]) AND a.blob_url IS NOT NULL
        AND NOT m.is_deleted AND m.screening_status='allowed' AND COALESCE(ai.spam_verdict,'inbox') <> 'spam'
    )
    SELECT kind,id,left(title,500) AS title,meta,
      CASE WHEN ${length} > 0 AND kind IN ('file','attachment') THEN (
        SELECT left(c.content,${length}) FROM file_search_items i
        JOIN file_search_chunks c ON c.item_id=i.id
        WHERE (kind='file' AND i.file_id=s.id) OR (kind='attachment' AND i.attachment_id=s.id)
        ORDER BY ts_rank_cd(c.search,websearch_to_tsquery('simple',${terms})) DESC,c.chunk_id LIMIT 1
      ) ELSE excerpt END AS excerpt
    FROM sources s
  `;
  const byKey = new Map(rows.map((row) => [row.kind + ':' + row.id, row]));
  return refs.map(({ kind, id }) => {
    const unavailable = {
      kind,
      id,
      unavailable: true,
      excerpt: undefined,
      title: 'Unavailable item',
      meta: {},
    };
    const [base, date] = id.split(':');
    const row = byKey.get(kind + ':' + base);
    if (!row) return unavailable;
    let meta = row.meta;
    if (kind === 'event') {
      const day = date ?? meta.date;
      const occurrence = expandEventsPage([{ id: base, ...meta }], undefined, {
        from: day,
        to: day,
      }).events.find((event) => event.id === id);
      if (!occurrence) return unavailable;
      meta = {
        date: occurrence.date,
        start: meta.start,
        duration: meta.duration,
        allDay: meta.allDay,
        location: meta.location,
      };
    }
    return {
      kind,
      id,
      title: row.title,
      unavailable: false,
      meta,
      ...(question && { excerpt: row.excerpt }),
    };
  });
}
