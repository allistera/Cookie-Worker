import { describe, expect, test, vi } from 'vitest';
import {
  deleteStoredFile,
  documentImageUrl,
  readStoredFile,
  storedFileKey,
} from './storedFiles.js';

const KEY = 'mail-attachments/abc/0';
const URL_FORM = `https://store.private.blob.vercel-storage.com/${KEY}`;

/** @param {any} [object] */
const envWith = (object = null) =>
  /** @type {any} */ ({
    FILES: { get: vi.fn(async () => object), delete: vi.fn(async () => undefined) },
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
  test('reads the key inside an old Blob URL from R2', async () => {
    const env = envWith({ body: 'stream', size: 6, httpMetadata: { contentType: 'text/plain' } });
    expect(await readStoredFile(env, URL_FORM)).toEqual({
      stream: 'stream',
      size: 6,
      contentType: 'text/plain',
    });
    expect(env.FILES.get).toHaveBeenCalledExactlyOnceWith(KEY);
  });

  test('answers null for a missing file or bucket', async () => {
    expect(await readStoredFile(envWith(), KEY)).toBeNull();
    expect(await readStoredFile({}, KEY)).toBeNull();
  });

  test('raises an R2 failure rather than reporting a missing file', async () => {
    const env = envWith();
    env.FILES.get.mockRejectedValue(new Error('r2 down'));
    await expect(readStoredFile(env, KEY)).rejects.toThrow('r2 down');
  });
});

describe('deleteStoredFile', () => {
  test('deletes the key inside an old Blob URL', async () => {
    const env = envWith();
    await deleteStoredFile(env, URL_FORM);
    expect(env.FILES.delete).toHaveBeenCalledExactlyOnceWith(KEY);
  });

  test('raises an R2 failure so the job is retried', async () => {
    const env = envWith();
    env.FILES.delete.mockRejectedValue(new Error('r2 down'));
    await expect(deleteStoredFile(env, KEY)).rejects.toThrow('r2 down');
  });

  test('refuses to report success without a bucket', async () => {
    await expect(deleteStoredFile({}, KEY)).rejects.toThrow('File storage is not configured');
  });
});
