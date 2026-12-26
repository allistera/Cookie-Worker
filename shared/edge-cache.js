/**
 * Helpers around Cloudflare Workers Cache API (`caches.default`).
 *
 * Returns `null` outside Workers runtimes (for example Vitest/Node) so callers
 * degrade cleanly without branching on environment globals. Cache read/write
 * failures are swallowed so an unavailable or rejected edge cache never turns
 * a valid response into an error.
 */

/** @returns {Cache | null} */
export function edgeCache() {
  const storage = /** @type {{default?: Cache} | undefined} */ (globalThis.caches);
  return storage?.default ?? null;
}

/**
 * Normalizes a URL string into a GET Request suitable as a `caches.default` key.
 *
 * @param {string} url
 */
export function cacheKey(url) {
  return new Request(url, { method: 'GET' });
}

/**
 * @param {Cache | null} cache
 * @param {Request} key
 * @returns {Promise<Response | null>}
 */
export async function safeCacheMatch(cache, key) {
  if (!cache) return null;
  try {
    return (await cache.match(key)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Stores a response in the edge cache. When `waitUntil` is supplied the write
 * is scheduled after the caller returns; otherwise it is awaited so the
 * Workers runtime does not cancel it when the invocation ends.
 *
 * @param {Cache | null} cache
 * @param {Request} key
 * @param {Response} response
 * @param {((promise: Promise<unknown>) => void) | undefined} [waitUntil]
 * @returns {Promise<void>}
 */
export async function safeCachePut(cache, key, response, waitUntil) {
  if (!cache) return;
  const write = Promise.resolve()
    .then(() => cache.put(key, response))
    .catch(() => undefined);
  if (waitUntil) {
    waitUntil(write);
    return;
  }
  await write;
}
