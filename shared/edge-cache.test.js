import { afterEach, describe, expect, test, vi } from 'vitest';
import { cacheKey, edgeCache, safeCacheMatch, safeCachePut } from './edge-cache.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('edge-cache helpers', () => {
  test('edgeCache returns null when globalThis.caches is unavailable', () => {
    vi.stubGlobal('caches', undefined);
    expect(edgeCache()).toBeNull();
  });

  test('edgeCache returns caches.default when available', () => {
    const mockCache = { match: vi.fn(), put: vi.fn() };
    vi.stubGlobal('caches', { default: mockCache });
    expect(edgeCache()).toBe(mockCache);
  });

  test('cacheKey builds a GET Request for the URL', () => {
    const key = cacheKey('https://example.com/.well-known/oauth-protected-resource');
    expect(key.method).toBe('GET');
    expect(key.url).toBe('https://example.com/.well-known/oauth-protected-resource');
  });

  test('safeCacheMatch returns null when cache is null or throws', async () => {
    const key = cacheKey('https://example.com/resource');
    expect(await safeCacheMatch(null, key)).toBeNull();

    const failing = /** @type {any} */ ({
      match: vi.fn(async () => {
        throw new Error('cache unavailable');
      }),
    });
    expect(await safeCacheMatch(failing, key)).toBeNull();
  });

  test('safeCachePut uses waitUntil when provided and swallows errors', async () => {
    const key = cacheKey('https://example.com/resource');
    const response = new Response('ok');
    const pending = [];
    const failing = /** @type {any} */ ({
      put: vi.fn(async () => {
        throw new Error('rejected');
      }),
    });

    await safeCachePut(failing, key, response, (promise) => pending.push(promise));
    expect(pending).toHaveLength(1);
    await expect(pending[0]).resolves.toBeUndefined();
    expect(failing.put).toHaveBeenCalledWith(key, response);

    await expect(safeCachePut(null, key, response)).resolves.toBeUndefined();
    await expect(safeCachePut(failing, key, response)).resolves.toBeUndefined();
  });
});
