import { get } from '@vercel/blob';
import { privateBlobPathname } from '../../../shared/private-blob.js';

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_BATCH = 5;

// Claim only visible sources. A crashed invocation gives up its lease
// automatically. The third failed attempt parks the item for inspection.
/** @param {import('postgres').Sql} sql */
async function claim(sql) {
  const [job] = await sql`
    WITH pending AS (
      SELECT i.id, s.user_id, s.object_key, s.blob_url, s.size_bytes
        FROM file_search_items i JOIN file_search_sources s ON s.id = i.id
       WHERE i.next_attempt_at <= now()
       ORDER BY i.next_attempt_at, i.id LIMIT 1
       FOR UPDATE OF i SKIP LOCKED
    )
    UPDATE file_search_items i
       SET lease_token = gen_random_uuid(), attempts = i.attempts + 1,
           next_attempt_at = CASE WHEN i.attempts < 2 THEN now() + interval '10 minutes' END
      FROM pending p WHERE i.id = p.id
    RETURNING p.*, i.next_page, i.lease_token, i.attempts
  `;
  return job;
}

async function download(job, env) {
  if (Number(job.size_bytes) > MAX_BYTES) throw new Error('File too large');
  let object;
  if (job.object_key?.startsWith(job.user_id + '/')) {
    object = await env.FILES.get(job.object_key);
  } else if (job.blob_url && env.BLOB_READ_WRITE_TOKEN) {
    const blob = await get(privateBlobPathname(job.blob_url), {
      access: 'private',
      token: env.BLOB_READ_WRITE_TOKEN,
      abortSignal: AbortSignal.timeout(30000),
    });
    if (blob?.stream) object = { body: blob.stream, size: blob.blob.size };
  }
  if (!object) throw new Error('Object unavailable');
  if (!Number.isSafeInteger(object.size) || object.size < 1 || object.size > MAX_BYTES) {
    await object.body.cancel();
    throw new Error('Invalid size');
  }
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  if (bytes.length !== object.size) throw new Error('Incomplete file');
  return bytes;
}

// Small overlapping windows preserve phrases across boundaries and keep
// PostgreSQL text vectors and result snippets bounded even for long pages.
/** @param {{page:number|null,text:string}[]} pages */
function chunks(pages) {
  const parts = [];
  for (const { page, text } of pages) {
    for (let start = 0; start < text.length; start += 5700) {
      parts.push({ page_number: page, content: text.slice(start, start + 6000).toWellFormed() });
      if (start + 6000 >= text.length) break;
    }
  }
  return parts;
}

/** @param {import('postgres').Sql} sql */
async function save(sql, job, result) {
  const parts = chunks(result.pages);
  await sql.begin(async (tx) => {
    const [current] = await tx`
     UPDATE file_search_items
        SET attempts=0, lease_token=NULL, next_page=${result.next ?? 0},
            next_attempt_at=CASE WHEN ${result.next}::integer IS NOT NULL THEN now() END
      WHERE id=${job.id} AND lease_token=${job.lease_token}
     RETURNING id
   `;
    if (current && parts.length)
      await tx`
     INSERT INTO file_search_chunks (item_id,page_number,content)
       SELECT ${job.id}, page_number, content
       FROM jsonb_to_recordset(${tx.json(parts)}::jsonb) AS part(page_number integer,content text)
   `;
  });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {{FILES:Pick<R2Bucket,'get'>,BLOB_READ_WRITE_TOKEN:string}} env
 * @param {(bytes:Uint8Array,start:number,retry:boolean)=>Promise<{pages:{page:number|null,text:string}[],next:number|null,scanned:number}>} extract
 */
export async function processBatch(sql, env, extract) {
  const counts = { processed: 0, failed: 0 };
  for (let i = 0; i < MAX_BATCH; i++) {
    const job = await claim(sql);
    if (!job) break;
    try {
      const bytes = await download(job, env);
      const result = await extract(bytes, job.next_page, job.attempts > 1);
      await save(sql, job, result);
      counts.processed++;
      if (result.scanned || result.next !== null || bytes.length > 5 * 1024 * 1024) break;
    } catch {
      // Never log a private key, file text or an exception from a parser.
      await sql`UPDATE file_search_items SET lease_token=NULL
               WHERE id=${job.id} AND lease_token=${job.lease_token}`;
      counts.failed++;
    }
  }
  return counts;
}
