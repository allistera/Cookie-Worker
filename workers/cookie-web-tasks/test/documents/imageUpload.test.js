import { describe, expect, it, vi } from 'vitest';
import {
  getDocumentImageContent,
  getDocumentImageUrl,
  postImageUpload,
  sniffImageType,
} from '../../src/documents/imageUpload.js';
import { createMockSql } from '../helpers.js';

function pngBytes(length = 16) {
  const bytes = new Uint8Array(Math.max(length, 8));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

/** @param {{name?: string, type?: string, bytes?: Uint8Array | number}} [opts] */
function uploadRequest({ name = 'photo.png', type = 'image/png', bytes = pngBytes() } = {}) {
  const body = typeof bytes === 'number' ? new Uint8Array(bytes) : bytes;
  const payload = new ArrayBuffer(body.byteLength);
  new Uint8Array(payload).set(body);
  const form = new FormData();
  form.set('image', new File([payload], name, { type }));
  return new Request('https://cookie-web-tasks.example/tasks/image-upload', {
    method: 'POST',
    body: form,
  });
}

describe('sniffImageType', () => {
  it('recognizes a PNG signature', () => {
    expect(sniffImageType(pngBytes().buffer)).toEqual({ type: 'image/png', ext: 'png' });
  });

  it('rejects bytes that are not an image', () => {
    expect(sniffImageType(new Uint8Array([0x00, 0x01, 0x02, 0x03]).buffer)).toBeNull();
  });
});

/** @param {any} put */
const bucket = (put) => /** @type {any} */ ({ put });

describe('postImageUpload', () => {
  it('stores the image under a generated key and returns its private URL', async () => {
    const put = vi.fn().mockResolvedValue({});
    const sql = createMockSql();
    const response = await postImageUpload(uploadRequest(), { userId: 'user-1', sql }, bucket(put));

    expect(response.status).toBe(200);
    // The shape Cookie-Web and document_image_paths both recognise.
    expect(await response.json()).toEqual({
      url: `https://cookie-files.private.blob.vercel-storage.com/${put.mock.calls[0][0]}`,
    });
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/^documents\/user-1\/[0-9a-f-]{36}\.png$/),
      expect.any(ArrayBuffer),
      { httpMetadata: { contentType: 'image/png' } },
    );
    expect(sql.calls[0].text).toContain('INSERT INTO document_images');
    expect(sql.calls[0].values).toEqual([put.mock.calls[0][0], 'user-1']);
    expect(sql.mock.invocationCallOrder[0]).toBeLessThan(put.mock.invocationCallOrder[0]);
  });

  it('rejects a request with no image field', async () => {
    const put = vi.fn();
    const form = new FormData();
    form.set('other', 'x');
    const request = new Request('https://cookie-web-tasks.example/tasks/image-upload', {
      method: 'POST',
      body: form,
    });

    const response = await postImageUpload(request, {}, bucket(put));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('Unexpected or duplicate multipart field');
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects a non-multipart request without throwing', async () => {
    const put = vi.fn();
    const request = new Request('https://cookie-web-tasks.example/tasks/image-upload', {
      method: 'POST',
      body: 'not-multipart',
      headers: { 'Content-Type': 'text/plain' },
    });

    const response = await postImageUpload(request, {}, bucket(put));
    expect(response.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
  });

  it('checks quota before consuming the upload stream', async () => {
    const put = vi.fn();
    const request = uploadRequest();
    const getReader = vi.spyOn(/** @type {ReadableStream} */ (request.body), 'getReader');
    const response = await postImageUpload(
      request,
      {
        sql: /** @type {any} */ ({}),
        userId: 'owner',
        allowRequest: vi.fn().mockResolvedValue(false),
      },
      bucket(put),
    );
    expect(response.status).toBe(429);
    expect(getReader).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('bounds undeclared extra multipart data before storage', async () => {
    const form = new FormData();
    form.set('image', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'tiny.png'));
    form.set('padding', 'x'.repeat(6 * 1024 * 1024));
    const put = vi.fn();
    const response = await postImageUpload(
      new Request('https://example.invalid', {
        method: 'POST',
        body: form,
      }),
      {},
      bucket(put),
    );
    expect(response.status).toBe(413);
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects an oversized image without calling storage', async () => {
    const put = vi.fn();
    const response = await postImageUpload(
      uploadRequest({ bytes: 5 * 1024 * 1024 + 1 }),
      {},
      bucket(put),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('5MB limit');
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects bytes that do not match a known image signature', async () => {
    const put = vi.fn();
    const response = await postImageUpload(
      uploadRequest({ type: 'image/png', bytes: new Uint8Array(16) }),
      {},
      bucket(put),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('Invalid file type');
    expect(put).not.toHaveBeenCalled();
  });

  it('503s when storage is not configured', async () => {
    const put = vi.fn();
    const response = await postImageUpload(uploadRequest(), {}, undefined);
    expect(response.status).toBe(503);
    expect(put).not.toHaveBeenCalled();
  });

  it('500s and does not leak details when storage fails', async () => {
    const put = vi.fn().mockRejectedValue(new Error('storage down'));
    const response = await postImageUpload(
      uploadRequest(),
      { userId: 'user-1', sql: createMockSql() },
      bucket(put),
    );

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('storage down');
  });
});

describe('postImageUpload failures', () => {
  it('reports a storage failure instead of only logging it', async () => {
    const error = new Error('storage unavailable');
    const put = vi.fn().mockRejectedValue(error);
    const report = vi.fn();
    const response = await postImageUpload(
      uploadRequest(),
      { report, userId: 'user-1', sql: createMockSql() },
      bucket(put),
    );
    expect(response.status).toBe(500);
    expect(report).toHaveBeenCalledWith('image_upload', error);
  });
});

describe('getDocumentImageContent', () => {
  const USER = '11111111-1111-4111-8111-111111111111';
  const KEY = `documents/${USER}/abc-XYZ.png`;
  const requestFor = (/** @type {string | undefined} */ url) => {
    const request = new URL('https://tasks.example/tasks/document-image-content');
    if (url !== undefined) request.searchParams.set('url', url);
    return request;
  };
  const files = () => ({
    get: vi.fn(async () => ({
      body: new Response('png').body,
      size: 3,
      httpMetadata: { contentType: 'image/png' },
    })),
  });

  it.each(['store1', 'cookie-files'])(
    "returns the caller's own image saved as %s",
    async (host) => {
      const FILES = files();
      const sql = createMockSql([[{ pathname: KEY }]]);
      const response = await getDocumentImageContent(
        requestFor(`https://${host}.private.blob.vercel-storage.com/${KEY}`),
        USER,
        sql,
        /** @type {any} */ ({ FILES }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('png');
      expect(response.headers.get('Content-Type')).toBe('image/png');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(FILES.get).toHaveBeenCalledExactlyOnceWith(KEY);
      expect(sql.calls[0].values).toEqual([KEY, USER]);
    },
  );

  it.each([
    ['another user', 'https://s.private.blob.vercel-storage.com/documents/other/a.png', 404],
    ['a mail attachment', 'https://s.private.blob.vercel-storage.com/mail-attachments/a/0', 404],
    ['a traversal', `https://s.private.blob.vercel-storage.com/documents/${USER}/%2E%2E/x`, 404],
    ['another host', `https://evil.example/${KEY}`, 400],
    ['a missing url', undefined, 400],
  ])('refuses %s without reading storage', async (_label, url, status) => {
    const FILES = files();
    const response = await getDocumentImageContent(
      requestFor(url),
      USER,
      createMockSql(),
      /** @type {any} */ ({ FILES }),
    );
    expect(response.status).toBe(status);
    expect(FILES.get).not.toHaveBeenCalled();
  });

  it('refuses an image pending deletion or already deleted', async () => {
    const FILES = files();
    const sql = createMockSql([[]]);
    const response = await getDocumentImageContent(
      requestFor(`https://s.private.blob.vercel-storage.com/${KEY}`),
      USER,
      sql,
      /** @type {any} */ ({ FILES }),
    );
    expect(response.status).toBe(404);
    expect(FILES.get).not.toHaveBeenCalled();
    expect(sql.calls[0].text).toContain('deleting_at IS NULL AND deleted_at IS NULL');
  });
});

describe('getDocumentImageUrl', () => {
  const USER = '11111111-1111-4111-8111-111111111111';
  const own = `https://store1.private.blob.vercel-storage.com/documents/${USER}/abc-XYZ.png`;

  function signer(overrides = {}) {
    return {
      issueSignedToken: vi.fn().mockResolvedValue('signed-token'),
      presignUrl: vi.fn().mockResolvedValue({ presignedUrl: `${own}?sig=1` }),
      token: 'blob-token',
      sql: createMockSql([[{ pathname: `documents/${USER}/abc-XYZ.png` }]]),
      now: () => Date.parse('2026-09-27T09:00:00Z'),
      ...overrides,
    };
  }

  function requestFor(url) {
    const request = new URL('https://tasks.example/tasks/document-image');
    if (url !== undefined) request.searchParams.set('url', url);
    return request;
  }

  it("signs a short-lived GET link for the caller's own image", async () => {
    const s = signer();
    const response = await getDocumentImageUrl(requestFor(own), USER, s);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      url: `${own}?sig=1`,
      expiresAt: '2026-09-27T10:00:00.000Z',
    });
    expect(s.issueSignedToken).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: `documents/${USER}/abc-XYZ.png`, operations: ['get'] }),
    );
    expect(s.presignUrl).toHaveBeenCalledWith(
      'signed-token',
      expect.objectContaining({ access: 'private', operation: 'get' }),
    );
  });

  it.each([
    ['another user', `https://store1.private.blob.vercel-storage.com/documents/other/abc.png`, 404],
    [
      'a mail attachment',
      `https://store1.private.blob.vercel-storage.com/attachments/${USER}/a.pdf`,
      404,
    ],
    [
      'a traversal',
      `https://store1.private.blob.vercel-storage.com/documents/${USER}/%2E%2E/x.png`,
      404,
    ],
    [
      'a public store',
      `https://store1.public.blob.vercel-storage.com/documents/${USER}/a.png`,
      400,
    ],
    ['another host', `https://evil.example/documents/${USER}/a.png`, 400],
    ['a missing url', undefined, 400],
  ])('refuses %s', async (_label, url, status) => {
    const s = signer();
    const response = await getDocumentImageUrl(requestFor(url), USER, s);
    expect(response.status).toBe(status);
    expect(s.issueSignedToken).not.toHaveBeenCalled();
  });

  it('503s without a storage token', async () => {
    const response = await getDocumentImageUrl(requestFor(own), USER, signer({ token: undefined }));
    expect(response.status).toBe(503);
  });

  // The token is requested while the ownership read runs, so it has been
  // asked for by now; what matters is that it is never turned into a link.
  it('refuses a new signed link for an image pending deletion or already deleted', async () => {
    const s = signer({ sql: createMockSql([[]]) });
    const response = await getDocumentImageUrl(requestFor(own), USER, s);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Image not found' });
    expect(s.presignUrl).not.toHaveBeenCalled();
    expect(s.sql.calls[0].text).toContain('deleting_at IS NULL AND deleted_at IS NULL');
  });

  it('asks for the token while the ownership read is still running', async () => {
    let finishRead = (/** @type {unknown[]} */ _rows) => {};
    const sql = vi.fn(() => new Promise((resolve) => (finishRead = resolve)));
    const s = signer({ sql });
    const pending = getDocumentImageUrl(requestFor(own), USER, s);
    await vi.waitFor(() => expect(sql).toHaveBeenCalled());
    expect(s.issueSignedToken).toHaveBeenCalledOnce();
    // Nothing is signed into a link until the read says the image is the caller's.
    expect(s.presignUrl).not.toHaveBeenCalled();
    finishRead([{ pathname: `documents/${USER}/abc-XYZ.png` }]);
    expect((await pending).status).toBe(200);
    expect(s.presignUrl).toHaveBeenCalledOnce();
  });

  it('still answers 404 for a missing image when the token could not be issued', async () => {
    const s = signer({
      sql: createMockSql([[]]),
      issueSignedToken: vi.fn().mockRejectedValue(new Error('storage api down')),
    });
    const response = await getDocumentImageUrl(requestFor(own), USER, s);
    expect(response.status).toBe(404);
    expect(s.presignUrl).not.toHaveBeenCalled();
  });

  it("raises a failure to issue the token for the caller's own image", async () => {
    const s = signer({
      issueSignedToken: vi.fn().mockRejectedValue(new Error('storage api down')),
    });
    await expect(getDocumentImageUrl(requestFor(own), USER, s)).rejects.toThrow('storage api down');
    expect(s.presignUrl).not.toHaveBeenCalled();
  });

  it('raises a failed ownership read without leaving the token request unhandled', async () => {
    const s = signer({
      sql: vi.fn().mockRejectedValue(new Error('connection lost')),
      issueSignedToken: vi.fn().mockRejectedValue(new Error('storage api down')),
    });
    await expect(getDocumentImageUrl(requestFor(own), USER, s)).rejects.toThrow('connection lost');
    expect(s.presignUrl).not.toHaveBeenCalled();
  });
});
