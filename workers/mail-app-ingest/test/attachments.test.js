import { describe, expect, test, vi } from 'vitest';
import {
  MAX_ATTACHMENT_UPLOADS,
  attachmentObjectKey,
  deleteUploadedAttachments,
  uploadAttachments,
} from '../src/attachments.js';

const attachment = {
  filename: 'plan.pdf',
  mime_type: 'application/pdf',
  size: 3,
  content: new Uint8Array([1, 2, 3]).buffer,
};

describe('attachment uploads', () => {
  test('builds stable private paths without sender filenames', async () => {
    const first = await attachmentObjectKey('<message@example.com>', 0);
    const again = await attachmentObjectKey('<message@example.com>', 0);

    expect(first).toBe(again);
    expect(first).toMatch(/^mail-attachments\/[a-f0-9]{64}\/0$/u);
    expect(first).not.toContain('message@example.com');
  });

  test('uses distinct paths for separate deliveries of the same message', async () => {
    const first = await attachmentObjectKey('<message@example.com>', 0, 'delivery-1');
    const duplicate = await attachmentObjectKey('<message@example.com>', 0, 'delivery-2');

    expect(first).not.toBe(duplicate);
    expect(first).toMatch(/^mail-attachments\/[a-f0-9]{64}\/0$/u);
    expect(duplicate).toMatch(/^mail-attachments\/[a-f0-9]{64}\/0$/u);
  });

  /** @param {(key: string, bytes: any) => Promise<any>} [put] */
  const bucketWith = (put = async () => ({})) => /** @type {any} */ ({ put: vi.fn(put) });

  test('stores the bytes in the private bucket and returns the object key', async () => {
    const bucket = bucketWith();
    const result = await uploadAttachments([attachment], '<message@example.com>', bucket);

    expect(result.failures).toEqual([]);
    expect(result.attachments[0]).toMatchObject({
      filename: 'plan.pdf',
      size: 3,
      blob_url: expect.stringMatching(/^mail-attachments\/[a-f0-9]{64}\/0$/u),
    });
    expect(result.attachments[0].content).toBeUndefined();
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith(
      result.attachments[0].blob_url,
      attachment.content,
      { httpMetadata: { contentType: 'application/pdf' } },
    );
  });

  test('cannot overwrite an attachment from an earlier delivery', async () => {
    const objects = new Map();
    const bucket = bucketWith(async (key, content) => objects.set(key, new Uint8Array(content)));
    const replacement = { ...attachment, content: new Uint8Array([9, 9, 9]).buffer };

    const original = await uploadAttachments([attachment], '<message@example.com>', bucket);
    const duplicate = await uploadAttachments([replacement], '<message@example.com>', bucket);

    expect(original.attachments[0].blob_url).not.toBe(duplicate.attachments[0].blob_url);
    expect([...objects.values()].map((bytes) => [...bytes])).toEqual([
      [1, 2, 3],
      [9, 9, 9],
    ]);
  });

  test('isolates an upload failure and keeps metadata storable', async () => {
    const error = new Error('upload failed');
    const result = await uploadAttachments(
      [attachment],
      '<message@example.com>',
      bucketWith(async () => {
        throw error;
      }),
    );

    expect(result.attachments[0]).toMatchObject({ filename: 'plan.pdf', blob_url: null });
    expect(result.attachments[0].content).toBeUndefined();
    expect(result.failures).toEqual([{ index: 0, error }]);
  });

  test('uploads with bounded concurrency while preserving input order', async () => {
    let active = 0;
    let maximumActive = 0;
    const bucket = bucketWith(async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
    });

    const result = await uploadAttachments(
      Array.from({ length: 9 }, (_, index) => ({ ...attachment, filename: `${index}.pdf` })),
      '<message@example.com>',
      bucket,
    );

    expect(maximumActive).toBe(4);
    expect(result.attachments.map(({ filename }) => filename)).toEqual(
      Array.from({ length: 9 }, (_, index) => `${index}.pdf`),
    );
  });

  test('caps uploads at the hard limit and stores the rest metadata-only', async () => {
    const bucket = bucketWith();
    const many = Array.from({ length: MAX_ATTACHMENT_UPLOADS + 10 }, (_, index) => ({
      ...attachment,
      filename: `${index}.pdf`,
    }));

    const result = await uploadAttachments(many, '<message@example.com>', bucket);

    expect(bucket.put).toHaveBeenCalledTimes(MAX_ATTACHMENT_UPLOADS);
    expect(result.skipped).toBe(10);
    expect(result.failures).toEqual([]);
    for (let index = 0; index < MAX_ATTACHMENT_UPLOADS; index += 1) {
      expect(result.attachments[index].blob_url).toMatch(/^mail-attachments\//u);
    }
    for (let index = MAX_ATTACHMENT_UPLOADS; index < many.length; index += 1) {
      expect(result.attachments[index]).toMatchObject({ filename: `${index}.pdf`, blob_url: null });
      expect(result.attachments[index].content).toBeUndefined();
    }
  });

  test('deletes every successfully uploaded file in one request', async () => {
    const bucket = /** @type {any} */ ({ delete: vi.fn(async () => undefined) });
    const deleted = await deleteUploadedAttachments(
      [
        { blob_url: 'mail-attachments/a/0' },
        { blob_url: null },
        { blob_url: 'mail-attachments/a/2' },
      ],
      bucket,
    );

    expect(deleted).toBe(2);
    expect(bucket.delete).toHaveBeenCalledExactlyOnceWith([
      'mail-attachments/a/0',
      'mail-attachments/a/2',
    ]);
  });
});
