const encoder = new TextEncoder();
const UPLOAD_CONCURRENCY = 4;
/**
 * Ceiling on uploads per delivery. Each is one R2 write, which leaves the
 * invocation's subrequest cap room for forward(), AI enrichment and cleanup.
 */
export const MAX_ATTACHMENT_UPLOADS = 20;

/**
 * A sender-data-free object key. The per-delivery identifier keeps retries
 * immutable so a duplicate delivery cannot replace an existing object.
 *
 * @param {string} messageId
 * @param {number} index
 * @param {string} [deliveryId]
 */
export async function attachmentObjectKey(messageId, index, deliveryId = '') {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`${messageId}\0${deliveryId}`),
  );
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `mail-attachments/${hash}/${index}`;
}

/**
 * Uploads attachment bytes to the private R2 bucket. Each failure is isolated
 * so the email and the other attachments can still be stored. blob_url, the
 * column's name from when files lived in Vercel Blob, holds the object key.
 *
 * Attachments past the upload cap are stored metadata-only with a null
 * blob_url. Without this cap an email with dozens of attachments
 * exhausts the platform per-invocation subrequest limit mid-upload, which
 * fails before storeEmail commits and turns every MTA retry into a
 * deterministic poison-message loop.
 *
 * @param {{filename: string | null, mime_type: string, size: number, content: ArrayBuffer}[]} attachments
 * @param {string} messageId
 * @param {Pick<R2Bucket, 'put'> | undefined} bucket
 */
export async function uploadAttachments(attachments, messageId, bucket) {
  const stored = Array.from({ length: attachments.length });
  const failures = [];
  const deliveryId = crypto.randomUUID();
  let nextIndex = 0;

  const uploadCount = Math.min(attachments.length, MAX_ATTACHMENT_UPLOADS);

  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, uploadCount) }, async () => {
    while (nextIndex < uploadCount) {
      const index = nextIndex++;
      const attachment = attachments[index];
      try {
        if (!bucket) throw new Error('File storage is not configured');
        const key = await attachmentObjectKey(messageId, index, deliveryId);
        await bucket.put(key, attachment.content, {
          httpMetadata: { contentType: attachment.mime_type || 'application/octet-stream' },
        });
        stored[index] = { ...attachment, content: undefined, blob_url: key };
      } catch (error) {
        stored[index] = { ...attachment, content: undefined, blob_url: null };
        failures.push({ index, error });
      }
    }
  });
  await Promise.all(workers);

  let skipped = 0;
  for (let index = 0; index < attachments.length; index += 1) {
    if (stored[index] === undefined) {
      stored[index] = { ...attachments[index], content: undefined, blob_url: null };
      skipped += 1;
    }
  }

  return {
    attachments: stored,
    failures: failures.sort((a, b) => a.index - b.index),
    skipped,
  };
}

/**
 * Delete files uploaded by this delivery when no database row retained them.
 * Metadata-only attachments have a null key and need no cleanup.
 *
 * @param {{blob_url?: string | null}[]} attachments
 * @param {Pick<R2Bucket, 'delete'> | undefined} bucket
 */
export async function deleteUploadedAttachments(attachments, bucket) {
  const keys = attachments.map((attachment) => attachment.blob_url).filter(Boolean);
  if (keys.length === 0) return 0;
  if (!bucket) throw new Error('File storage is not configured');
  await bucket.delete(/** @type {string[]} */ (keys));
  return keys.length;
}
