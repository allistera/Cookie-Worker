import { BlobNotFoundError, del, get } from '@vercel/blob';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  deleteStoredFile,
  documentImageUrl,
  readStoredFile,
  storedFileKey,
} from './storedFiles.js';

vi.mock('@vercel/blob', async (original) => ({
  ...(await original()),
  del: vi.fn(),
  get: vi.fn(),
}));

const KEY = 'mail-attachments/abc/0';
const URL_FORM = `https://store.private.blob.vercel-storage.com/${KEY}`;

/** @param {any} [object] */
const envWith = (object = null) =>
  /** @type {any} */ ({
    FILES: { get: vi.fn(async () => object), delete: vi.fn(async () => undefined) },
    BLOB_READ_WRITE_TOKEN: 'token',
  });

beforeEach(() => {
  vi.mocked(del).mockReset();
  vi.mocked(get).mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('storedFileKey', () => {
  test('reads the same key from an object key and an old Blob URL', () => {
    expect(storedFileKey(KEY)).toBe(KEY);
    expect(storedFileKey(URL_FORM)).toBe(KEY);
    expect(storedFileKey(documentImageUrl('documents/u/a.png'))).toBe('documents/u/a.png');
  });

  test.each([
    'https://evil.example/mail-attachments/abc/0',
    'other/abc/0',
    'documents/u/../v/a.png',
    '',
  ])('refuses %j', (reference) => {
    expect(() => storedFileKey(reference)).toThrow();
  });
});

describe('readStoredFile', () => {
  test('reads R2 and leaves Blob alone when the file is there', async () => {
    const env = envWith({ body: 'stream', size: 6, httpMetadata: { contentType: 'text/plain' } });
    expect(await readStoredFile(env, URL_FORM)).toEqual({
      stream: 'stream',
      size: 6,
      contentType: 'text/plain',
    });
    expect(env.FILES.get).toHaveBeenCalledWith(KEY);
    expect(get).not.toHaveBeenCalled();
  });

  test('falls back to Blob and logs it without the full key', async () => {
    vi.mocked(get).mockResolvedValue(
      /** @type {any} */ ({ stream: 'old', blob: { size: 3, contentType: 'image/png' } }),
    );
    expect(await readStoredFile(envWith(), URL_FORM)).toEqual({
      stream: 'old',
      size: 3,
      contentType: 'image/png',
    });
    expect(get).toHaveBeenCalledWith(
      KEY,
      expect.objectContaining({ access: 'private', token: 'token' }),
    );
    expect(vi.mocked(console.log).mock.calls).toEqual([
      ['{"event":"stored_file_blob_fallback","folder":"mail-attachments"}'],
    ]);
  });

  test('answers null when neither store has the file, or Blob is retired', async () => {
    vi.mocked(get).mockResolvedValue(null);
    expect(await readStoredFile(envWith(), KEY)).toBeNull();
    vi.mocked(get).mockClear();
    expect(
      await readStoredFile({ ...envWith(), BLOB_READ_WRITE_TOKEN: undefined }, KEY),
    ).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  test('raises an R2 failure rather than hiding it behind the fallback', async () => {
    const env = envWith();
    env.FILES.get.mockRejectedValue(new Error('r2 down'));
    await expect(readStoredFile(env, KEY)).rejects.toThrow('r2 down');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('deleteStoredFile', () => {
  test('deletes from both stores and accepts a file Blob no longer has', async () => {
    const env = envWith();
    vi.mocked(del).mockRejectedValue(new BlobNotFoundError());
    await deleteStoredFile(env, URL_FORM);
    expect(env.FILES.delete).toHaveBeenCalledWith(KEY);
    expect(del).toHaveBeenCalledWith(KEY, { token: 'token' });
  });

  test('raises any other Blob failure so the job is retried', async () => {
    vi.mocked(del).mockRejectedValue(new Error('blob down'));
    await expect(deleteStoredFile(envWith(), KEY)).rejects.toThrow('blob down');
  });

  test('refuses to report success without a bucket', async () => {
    await expect(deleteStoredFile({ BLOB_READ_WRITE_TOKEN: 'token' }, KEY)).rejects.toThrow(
      'File storage is not configured',
    );
    expect(del).not.toHaveBeenCalled();
  });
});
