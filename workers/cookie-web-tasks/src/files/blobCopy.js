import { createHash } from 'node:crypto';
import { get, list } from '@vercel/blob';

// Temporary: copies what is still only in Vercel Blob to the same key in R2.
// It never deletes from either store. Remove it, with the Blob fallback in
// shared/storedFiles.js, once the Blob store is retired.

// Two storage calls a file, kept well inside one invocation's request limit.
const MAX_COPIES = 400;
// Files are at most 25 MB and are held in memory to be hashed.
const CONCURRENCY = 3;

/** @param {R2Bucket} bucket */
async function r2Keys(bucket) {
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {string | undefined} */
  let cursor;
  do {
    const page = await bucket.list({ cursor });
    for (const object of page.objects) keys.add(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/** @param {string} token @param {typeof list} listBlobs */
async function allBlobs(token, listBlobs) {
  const blobs = [];
  /** @type {string | undefined} */
  let cursor;
  do {
    const page = await listBlobs({ token, limit: 1000, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

/**
 * Must run after object cleanup in the same tick, never beside it: cleanup is
 * the only thing that deletes these files, so a file listed here cannot be
 * deleted while it is being copied.
 *
 * @param {{FILES?: R2Bucket, BLOB_READ_WRITE_TOKEN?: string}} env
 * @param {(error: unknown) => void} report
 * @param {{listBlobs?: typeof list, getBlob?: typeof get}} [deps]
 */
export async function copyBlobsToR2(env, report, { listBlobs = list, getBlob = get } = {}) {
  const { FILES: bucket, BLOB_READ_WRITE_TOKEN: token } = env;
  if (!bucket || !token) return null;
  const [keys, blobs] = await Promise.all([r2Keys(bucket), allBlobs(token, listBlobs)]);
  // R2 writes are all or nothing, so a key it holds is never a partial copy,
  // and overwriting one could only undo a newer write.
  const missing = blobs.filter((blob) => !keys.has(blob.pathname));
  const queue = missing.slice(0, MAX_COPIES);
  const summary = { total: blobs.length, copied: 0, failed: 0, remaining: 0 };

  const copyNext = async () => {
    for (let blob = queue.shift(); blob; blob = queue.shift()) {
      try {
        const source = await getBlob(blob.pathname, { access: 'private', token });
        if (!source?.stream) throw new Error('Blob is unavailable');
        const bytes = new Uint8Array(await new Response(source.stream).arrayBuffer());
        if (bytes.byteLength !== blob.size) throw new Error('Blob download was incomplete');
        // R2 refuses the write when the bytes it received do not match.
        await bucket.put(blob.pathname, bytes, {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          httpMetadata: { contentType: source.blob.contentType },
        });
        summary.copied++;
      } catch (error) {
        summary.failed++;
        report(error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, copyNext));
  summary.remaining = missing.length - summary.copied;
  console.log(JSON.stringify({ event: 'blob_copy', ...summary }));
  return summary;
}
