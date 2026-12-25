/**
 * The object key inside a private file URL saved when files were in Vercel
 * Blob, or in a document image URL, which keeps that shape. Throws for any
 * other URL, so a caller can never be pointed at a public or foreign one.
 *
 * @param {string} blobUrl
 */
export function privateBlobPathname(blobUrl) {
  const url = new URL(blobUrl);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.private.blob.vercel-storage.com')) {
    throw new Error('Not a private Blob storage URL');
  }
  return decodeURIComponent(url.pathname.replace(/^\//, ''));
}
