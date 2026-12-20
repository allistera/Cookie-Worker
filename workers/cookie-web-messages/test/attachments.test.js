import { describe, expect, test, vi } from 'vitest';
import {
  fetchMessageAttachments,
  getAttachment,
  getAttachmentContent,
} from '../src/attachments.js';
import { createMockSql } from './helpers.js';

const USER_ID = '99999999-9999-4999-8999-999999999999';
const MESSAGE_ID = '11111111-1111-1111-1111-111111111111';
const ATTACHMENT_ID = '33333333-3333-3333-3333-333333333333';

describe('getAttachment', () => {
  /** @param {any} [overrides] */
  function blobDeps(overrides = {}) {
    return {
      issueSignedToken: vi
        .fn()
        .mockResolvedValue({ clientSigningToken: 'a', delegationToken: 'b' }),
      presignUrl: vi
        .fn()
        .mockResolvedValue({ presignedUrl: 'https://blob.vercel-storage.com/signed' }),
      getDownloadUrl: vi.fn((url) => `${url}?download=1`),
      token: 'blob-token',
      ...overrides,
    };
  }

  test('issues a signed download URL for an owned attachment', async () => {
    const sql = createMockSql([
      [
        {
          filename: 'plan.pdf',
          content_type: 'application/pdf',
          blob_url: 'https://store123.private.blob.vercel-storage.com/plan.pdf',
        },
      ],
    ]);
    const response = await getAttachment(sql, USER_ID, ATTACHMENT_ID, blobDeps());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(body).toEqual({
      url: 'https://blob.vercel-storage.com/signed?download=1',
      filename: 'plan.pdf',
      contentType: 'application/pdf',
    });
  });

  test('404s when the attachment has no blob URL', async () => {
    const sql = createMockSql([[{ filename: 'x', content_type: 'x', blob_url: null }]]);
    const response = await getAttachment(sql, USER_ID, ATTACHMENT_ID, blobDeps());
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  });

  test('rejects a malformed id with 400, still carrying the no-store header', async () => {
    const sql = createMockSql();
    const response = await getAttachment(sql, USER_ID, 'not-a-uuid', blobDeps());
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(sql).not.toHaveBeenCalled();
  });

  test('500s and does not leak details when signing fails', async () => {
    const sql = createMockSql([
      [
        {
          filename: 'plan.pdf',
          content_type: 'application/pdf',
          blob_url: 'https://store123.private.blob.vercel-storage.com/plan.pdf',
        },
      ],
    ]);
    const response = await getAttachment(
      sql,
      USER_ID,
      ATTACHMENT_ID,
      blobDeps({
        issueSignedToken: vi.fn().mockRejectedValue(new Error('blob API down')),
      }),
    );
    expect(response.status).toBe(500);
  });
});

describe('getAttachmentContent', () => {
  const ROW = {
    filename: 'Information_Form and Benefits.docx',
    content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    blob_url: 'https://store123.private.blob.vercel-storage.com/mail-attachments/abc/1',
  };
  const readBlob = () => vi.fn().mockResolvedValue({ stream: new Blob(['bytes']).stream() });

  test('streams an owned attachment under its original filename', async () => {
    const read = readBlob();
    const response = await getAttachmentContent(
      createMockSql([[ROW]]),
      USER_ID,
      ATTACHMENT_ID,
      read,
    );

    expect(response.status).toBe(200);
    expect(read).toHaveBeenCalledWith(ROW.blob_url);
    expect(response.headers.get('Content-Type')).toBe(ROW.content_type);
    expect(response.headers.get('Content-Disposition')).toBe(
      'attachment; filename="Information_Form and Benefits.docx"; ' +
        "filename*=UTF-8''Information_Form%20and%20Benefits.docx",
    );
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await response.text()).toBe('bytes');
  });

  test('keeps a non-ASCII filename in the UTF-8 form', async () => {
    const response = await getAttachmentContent(
      createMockSql([[{ ...ROW, filename: 'Résumé "final".pdf' }]]),
      USER_ID,
      ATTACHMENT_ID,
      readBlob(),
    );
    expect(response.headers.get('Content-Disposition')).toBe(
      'attachment; filename="R_sum_ _final_.pdf"; ' +
        "filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22.pdf",
    );
  });

  test('404s when the attachment is missing, was never stored, or its blob is gone', async () => {
    const read = readBlob();
    for (const rows of [[], [{ ...ROW, blob_url: null }]]) {
      const response = await getAttachmentContent(
        createMockSql([rows]),
        USER_ID,
        ATTACHMENT_ID,
        read,
      );
      expect(response.status).toBe(404);
    }
    expect(read).not.toHaveBeenCalled();

    const gone = await getAttachmentContent(
      createMockSql([[ROW]]),
      USER_ID,
      ATTACHMENT_ID,
      vi.fn().mockResolvedValue(null),
    );
    expect(gone.status).toBe(404);
  });

  test('rejects a malformed id with 400 before reading anything', async () => {
    const sql = createMockSql();
    const response = await getAttachmentContent(sql, USER_ID, 'not-a-uuid', readBlob());
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  test('500s without leaking details when the blob read fails', async () => {
    const response = await getAttachmentContent(
      createMockSql([[ROW]]),
      USER_ID,
      ATTACHMENT_ID,
      vi.fn().mockRejectedValue(new Error('blob API down')),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to read attachment' });
  });
});

describe('fetchMessageAttachments', () => {
  test('reads the attachments table scoped to the message, ordered by filename', () => {
    /** @type {string} */
    let query = '';
    /** @type {unknown[]} */
    const values = [];
    const sql = (/** @type {TemplateStringsArray} */ strings, /** @type {unknown[]} */ ...vals) => {
      query = strings.join('?');
      values.push(...vals);
      return [];
    };

    fetchMessageAttachments(/** @type {any} */ (sql), MESSAGE_ID);

    expect(query).toContain('FROM attachments');
    expect(query).toContain('blob_url IS NOT NULL');
    expect(query).toContain('WHERE message_id =');
    expect(query).toContain('ORDER BY filename');
    expect(values).toEqual([MESSAGE_ID]);
  });
});

// getAttachment reports its own failures as a 500, but a dropped connection
// is the worker's to retry on a fresh one, so that one is let through.
describe('getAttachment on a dropped connection', () => {
  test('rethrows a transient database error instead of answering 500', async () => {
    const sql = /** @type {any} */ (() => Promise.reject(new Error('Network connection lost.')));
    const blob = /** @type {any} */ ({});
    await expect(
      getAttachment(sql, 'user-1', '11111111-1111-1111-1111-111111111111', blob),
    ).rejects.toThrow('Network connection lost');
  });
});
