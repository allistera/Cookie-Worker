import { vi } from 'vitest';

/**
 * An R2 bucket held in memory: the calls the backup makes, with paged lists.
 *
 * @param {Record<string, string>} [initial]
 * @param {{pageSize?: number}} [options]
 */
export function memoryBucket(initial = {}, { pageSize = 1000 } = {}) {
  const stored = new Map(Object.entries(initial));
  const bucket = {
    list: vi.fn(async (/** @type {{cursor?: string}} */ { cursor } = {}) => {
      const start = Number(cursor ?? 0);
      const keys = [...stored.keys()].sort();
      const objects = keys
        .slice(start, start + pageSize)
        .map((key) => ({ key, size: String(stored.get(key)).length }));
      const next = start + pageSize;
      return next < keys.length
        ? { objects, truncated: true, cursor: String(next) }
        : { objects, truncated: false };
    }),
    get: vi.fn(async (/** @type {string} */ key) =>
      stored.has(key)
        ? {
            body: stored.get(key),
            httpMetadata: { contentType: 'text/plain' },
            customMetadata: { from: key },
            checksums: { md5: `md5-of-${stored.get(key)}` },
          }
        : null,
    ),
    put: vi.fn(
      async (
        /** @type {string} */ key,
        /** @type {string} */ body,
        /** @type {R2PutOptions} */ _options,
      ) => {
        stored.set(key, body);
      },
    ),
    delete: vi.fn(async (/** @type {string[]} */ keys) => {
      for (const key of keys) stored.delete(key);
    }),
    contents: () => Object.fromEntries(stored),
  };
  return /** @type {typeof bucket & R2Bucket} */ (/** @type {unknown} */ (bucket));
}
