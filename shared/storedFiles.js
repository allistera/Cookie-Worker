import { privateBlobPathname } from './private-blob.js';

// Mail attachments, composer uploads and document images live in the
// cookie-files R2 bucket. A stored reference is either the object key itself
// or, for files saved before the move from Vercel Blob, the old private Blob
// URL. The key is that URL's pathname, so saved rows and document blocks
// never had to be rewritten: changing attachments.blob_url would queue the
// old file for deletion and drop its search text.

const KEY = /^(?:mail-attachments|outbound-attachments|documents)\//;

// A document keeps its image as an absolute URL, and both the browser and the
// document_image_paths database function recognise one by this shape. The host
// is only a label: nothing requests it.
const IMAGE_URL_BASE = 'https://cookie-files.private.blob.vercel-storage.com/';

/** @typedef {{FILES?: R2Bucket}} StoredFilesEnv */

/**
 * The R2 key for a stored reference. Throws for anything that is neither a
 * known key nor a private-store URL.
 *
 * @param {string} reference
 */
export function storedFileKey(reference) {
  const key = KEY.test(reference) ? reference : privateBlobPathname(reference);
  if (!key || key.split('/').includes('..')) throw new Error('Not a stored file reference');
  return key;
}

/** @param {string} key */
export function documentImageUrl(key) {
  return IMAGE_URL_BASE + key;
}

/**
 * @param {StoredFilesEnv} env
 * @param {string} reference
 * @returns {Promise<{stream: ReadableStream<Uint8Array>, size: number, contentType?: string} | null>}
 */
export async function readStoredFile(env, reference) {
  const object = await env.FILES?.get(storedFileKey(reference));
  if (!object) return null;
  return {
    stream: object.body,
    size: object.size,
    contentType: object.httpMetadata?.contentType,
  };
}

/**
 * Removes a file. R2 does not report a missing one, so a repeated delete is
 * safe.
 *
 * @param {StoredFilesEnv} env
 * @param {string} reference
 */
export async function deleteStoredFile(env, reference) {
  if (!env.FILES) throw new Error('File storage is not configured');
  await env.FILES.delete(storedFileKey(reference));
}
