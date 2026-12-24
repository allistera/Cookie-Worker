import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyBlobsToR2 } from '../../src/files/blobCopy.js';

const text = (/** @type {string} */ value) => new TextEncoder().encode(value);

/** @param {Record<string, string>} blobs @param {Record<string, string>} [objects] */
function stores(blobs, objects = {}) {
  const stored = new Map(Object.entries(objects).map(([key, value]) => [key, text(value)]));
  const bucket = {
    list: vi.fn(async () => ({
      objects: [...stored].map(([key, bytes]) => ({ key, size: bytes.byteLength })),
      truncated: false,
    })),
    put: vi.fn(async (/** @type {string} */ key, /** @type {Uint8Array<ArrayBuffer>} */ bytes) => {
      stored.set(key, bytes);
    }),
  };
  const deps = /** @type {any} */ ({
    listBlobs: vi.fn(async () => ({
      blobs: Object.entries(blobs).map(([pathname, value]) => ({
        pathname,
        size: text(value).byteLength,
      })),
      hasMore: false,
    })),
    getBlob: vi.fn(async (/** @type {string} */ pathname) => ({
      stream: new Response(blobs[pathname]).body,
      blob: { contentType: 'text/plain' },
    })),
  });
  const env = /** @type {any} */ ({ FILES: bucket, BLOB_READ_WRITE_TOKEN: 'token' });
  return { bucket, deps, env, stored };
}

beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

describe('copyBlobsToR2', () => {
  it('copies only what R2 lacks, with a checksum R2 verifies', async () => {
    const { bucket, deps, env } = stores(
      { 'documents/u/a.png': 'aaa', 'mail-attachments/x/0': 'bbbb' },
      { 'documents/u/a.png': 'aaa' },
    );
    const report = vi.fn();
    expect(await copyBlobsToR2(env, report, deps)).toEqual({
      total: 2,
      copied: 1,
      failed: 0,
      remaining: 0,
    });
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith('mail-attachments/x/0', text('bbbb'), {
      sha256: createHash('sha256').update('bbbb').digest('hex'),
      httpMetadata: { contentType: 'text/plain' },
    });
    expect(report).not.toHaveBeenCalled();
    // A second run has nothing left to do.
    expect(await copyBlobsToR2(env, report, deps)).toMatchObject({ copied: 0, remaining: 0 });
  });

  it('never overwrites a file R2 already holds', async () => {
    const { bucket, deps, env } = stores(
      { 'documents/u/a.png': 'old' },
      { 'documents/u/a.png': 'newer' },
    );
    expect(await copyBlobsToR2(env, vi.fn(), deps)).toMatchObject({ copied: 0, remaining: 0 });
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('reports a failed or short download, copies the rest and leaves it for the next run', async () => {
    const { bucket, deps, env } = stores({ a: 'aaa', b: 'bbb', c: 'ccc' });
    deps.getBlob.mockImplementation(async (/** @type {string} */ pathname) => {
      if (pathname === 'a') throw new Error('blob down');
      const body = pathname === 'b' ? 'b' : 'ccc';
      return { stream: new Response(body).body, blob: { contentType: 'text/plain' } };
    });
    const report = vi.fn();
    expect(await copyBlobsToR2(env, report, deps)).toEqual({
      total: 3,
      copied: 1,
      failed: 2,
      remaining: 2,
    });
    expect(bucket.put.mock.calls.map(([key]) => key)).toEqual(['c']);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('follows every page of both listings', async () => {
    const { bucket, deps, env } = stores({});
    bucket.list
      .mockResolvedValueOnce(
        /** @type {any} */ ({ objects: [{ key: 'a', size: 1 }], truncated: true, cursor: 'r2' }),
      )
      .mockResolvedValueOnce({ objects: [{ key: 'b', size: 1 }], truncated: false });
    deps.listBlobs
      .mockResolvedValueOnce({ blobs: [{ pathname: 'a', size: 1 }], hasMore: true, cursor: 'blob' })
      .mockResolvedValueOnce({ blobs: [{ pathname: 'b', size: 1 }], hasMore: false });
    expect(await copyBlobsToR2(env, vi.fn(), deps)).toMatchObject({ total: 2, copied: 0 });
    expect(bucket.list).toHaveBeenLastCalledWith({ cursor: 'r2' });
    expect(deps.listBlobs).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'blob' }));
  });

  it('does nothing once the Blob token is gone', async () => {
    const { bucket, env, deps } = stores({ a: 'aaa' });
    expect(
      await copyBlobsToR2({ ...env, BLOB_READ_WRITE_TOKEN: undefined }, vi.fn(), deps),
    ).toBeNull();
    expect(bucket.list).not.toHaveBeenCalled();
  });
});
