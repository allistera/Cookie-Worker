import { expectContractResponse } from '../../../../shared/test/contracts.js';
import { describe, expect, it, vi } from 'vitest';
import { createMockSql } from '../helpers.js';
import {
  FILE_SEARCH_LIMIT,
  MAX_FILE_BYTES,
  MAX_FOLDER_FILES,
  contentDisposition,
  deleteFile,
  getFile,
  getFileContent,
  listFiles,
  sniffFileType,
  updateFile,
  uploadFile,
} from '../../src/files/files.js';

const USER = 'user-1';
const FILE_ID = '33333333-3333-4333-8333-333333333333';
const FOLDER_ID = '44444444-4444-4444-8444-444444444444';
const ROW = {
  id: FILE_ID,
  folder_id: null,
  name: 'notes.pdf',
  mime_type: 'application/pdf',
  size_bytes: 10,
  object_key: `${USER}/${FILE_ID}`,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};
const PUBLIC_ROW = (({ object_key: _key, ...rest }) => rest)(ROW);
// What a handler answers with for PUBLIC_ROW: a file that came from no email.
const PUBLIC_FILE = { ...PUBLIC_ROW, source_email: null };
const ATTACHMENT_ID = '55555555-5555-4555-8555-555555555555';
const MESSAGE_ID = '66666666-6666-4666-8666-666666666666';
// A file saved from an email attachment, as its row reads.
const SAVED_ROW = {
  ...PUBLIC_ROW,
  source_attachment_id: ATTACHMENT_ID,
  source_message_id: MESSAGE_ID,
};
const MESSAGE_ROW = {
  id: MESSAGE_ID,
  subject: 'Signed lease',
  from_name: 'Ada',
  from_address: 'ada@example.com',
  sent_to: null,
  sent_at: '2026-12-01T09:00:00.000Z',
  is_sent: false,
  is_unread: false,
  is_starred: true,
  is_archived: false,
};
const SOURCE_EMAIL = {
  message_id: MESSAGE_ID,
  subject: 'Signed lease',
  from_name: 'Ada',
  from_address: 'ada@example.com',
  sent_to: [],
  sent_at: '2026-12-01T09:00:00.000Z',
  is_sent: false,
  is_unread: false,
  is_starred: true,
  is_archived: false,
};
const allow = { allowRequest: async () => true };

function pdfBytes() {
  return new TextEncoder().encode('%PDF-1.4 x');
}

function pngBytes() {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
}

/** @param {{name?: string, type?: string, bytes?: Uint8Array, folder?: string, field?: string, source?: string}} [opts] */
function uploadRequest({
  name = 'notes.pdf',
  type = 'application/pdf',
  bytes = pdfBytes(),
  folder,
  field = 'file',
  source,
} = {}) {
  const payload = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(payload).set(bytes);
  const form = new FormData();
  form.set(field, new File([payload], name, { type }));
  if (folder) form.set('folder', folder);
  if (source) form.set('source_attachment', source);
  return new Request('https://cookie-web-tasks.example/files', { method: 'POST', body: form });
}

/** @returns {any} Shaped like the R2Bucket binding, loosely typed for stubbing. */
function r2() {
  return {
    put: vi.fn(async () => ({})),
    get: vi.fn(),
    delete: vi.fn(async () => undefined),
  };
}

describe('sniffFileType', () => {
  it('recognises a PDF', () => {
    expect(sniffFileType(pdfBytes().buffer)).toBe('application/pdf');
  });
  it('recognises a PNG', () => {
    expect(sniffFileType(pngBytes().buffer)).toBe('image/png');
  });
  it('returns null for anything else', () => {
    expect(sniffFileType(new Uint8Array([1, 2, 3, 4, 5]).buffer)).toBeNull();
  });
});

describe('contentDisposition', () => {
  it('encodes non-ASCII names per RFC 5987 and quotes the ASCII fallback', () => {
    expect(contentDisposition('résumé "final".pdf', true)).toBe(
      `inline; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`,
    );
    expect(contentDisposition('a.zip', false)).toBe(
      `attachment; filename="a.zip"; filename*=UTF-8''a.zip`,
    );
  });
});

describe('listFiles', () => {
  it('lists the root when no folder is given', async () => {
    const sql = createMockSql([[PUBLIC_ROW]]);
    const response = await listFiles(sql, USER, new URL('https://x/files'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ files: [PUBLIC_FILE], truncated: false });
    expect(sql.calls[0].text).toContain('folder_id IS NULL');
    expect(sql.calls[0].values).toContain(MAX_FOLDER_FILES + 1);
  });
  it('lists a folder by id', async () => {
    const sql = createMockSql([[]]);
    await listFiles(sql, USER, new URL(`https://x/files?folder=${FOLDER_ID}`));
    expect(sql.calls[0].values).toContain(FOLDER_ID);
  });
  it('caps a folder list and says when more files exist', async () => {
    const rows = Array.from({ length: MAX_FOLDER_FILES + 1 }, (_, index) => ({
      ...PUBLIC_ROW,
      id: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
    }));
    const sql = createMockSql([rows]);
    const body = await (
      await listFiles(sql, USER, new URL(`https://x/files?folder=${FOLDER_ID}`))
    ).json();
    expect(body.files).toHaveLength(MAX_FOLDER_FILES);
    expect(body.truncated).toBe(true);
    expect(sql.calls[0].values).toContain(MAX_FOLDER_FILES + 1);
  });
  it('rejects a malformed folder id', async () => {
    const response = await listFiles(createMockSql(), USER, new URL('https://x/files?folder=nope'));
    expect(response.status).toBe(400);
  });
  it('searches the names of files in every folder for the words in q', async () => {
    const inFolder = { ...PUBLIC_ROW, folder_id: FOLDER_ID };
    const sql = createMockSql([[PUBLIC_ROW, inFolder]]);
    const response = await listFiles(sql, USER, new URL('https://x/files?q=%20Notes%20'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      files: [PUBLIC_FILE, { ...PUBLIC_FILE, folder_id: FOLDER_ID }],
      truncated: false,
    });
    expect(sql.calls[0].text).toContain('name ILIKE');
    expect(sql.calls[0].text).not.toContain('folder_id IS NULL');
    expect(sql.calls[0].values).toEqual([USER, '%Notes%', 'Notes', FILE_SEARCH_LIMIT + 1]);
  });
  it('matches q as typed: % and _ are not wildcards', async () => {
    const sql = createMockSql([[]]);
    await listFiles(sql, USER, new URL('https://x/files?q=50%25_off%5C'));
    expect(sql.calls[0].values[1]).toBe('%50\\%\\_off\\\\%');
  });
  it('reads at most the first 100 characters of q', async () => {
    const sql = createMockSql([[]]);
    await listFiles(sql, USER, new URL(`https://x/files?q=${'a'.repeat(150)}`));
    expect(sql.calls[0].values[1]).toBe(`%${'a'.repeat(100)}%`);
  });
  it('says so when a search has more matches than it returns', async () => {
    const rows = Array.from({ length: FILE_SEARCH_LIMIT + 1 }, (_, index) => ({
      ...PUBLIC_ROW,
      id: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
    }));
    const sql = createMockSql([rows]);
    const body = await (await listFiles(sql, USER, new URL('https://x/files?q=notes'))).json();
    expect(body.files).toHaveLength(FILE_SEARCH_LIMIT);
    expect(body.truncated).toBe(true);
  });
  it('lists the root when q is blank', async () => {
    const sql = createMockSql([[PUBLIC_ROW]]);
    const response = await listFiles(sql, USER, new URL('https://x/files?q=%20'));
    expect(await response.json()).toEqual({ files: [PUBLIC_FILE], truncated: false });
    expect(sql.calls[0].text).toContain('folder_id IS NULL');
  });
  it('says which email a file saved from an attachment came from', async () => {
    const sql = createMockSql([[SAVED_ROW, PUBLIC_ROW], [MESSAGE_ROW]]);
    const response = await listFiles(sql, USER, new URL('https://x/files'));
    expect(await response.json()).toEqual({
      files: [{ ...PUBLIC_ROW, source_email: SOURCE_EMAIL }, PUBLIC_FILE],
      truncated: false,
    });
    expect(sql.calls[1].text).toContain('FROM messages');
    expect(sql.calls[1].text).toContain('NOT m.is_deleted');
    expect(sql.calls[1].values).toEqual([USER, [MESSAGE_ID]]);
  });
  it('names the people a sent email went to', async () => {
    const sent = {
      ...MESSAGE_ROW,
      is_sent: true,
      from_name: null,
      from_address: 'me@example.com',
      sent_to: [{ name: 'Bo', address: 'bo@example.com' }, { address: ' ' }, 'nonsense'],
    };
    const sql = createMockSql([[SAVED_ROW], [sent]]);
    const body = await (await listFiles(sql, USER, new URL('https://x/files'))).json();
    expect(body.files[0].source_email).toMatchObject({
      is_sent: true,
      sent_to: [{ name: 'Bo', address: 'bo@example.com' }],
    });
  });
  it('says so when the email a saved file came from is gone', async () => {
    const orphan = { ...SAVED_ROW, source_message_id: null };
    const sql = createMockSql([[SAVED_ROW, orphan], []]);
    const body = await (await listFiles(sql, USER, new URL('https://x/files'))).json();
    expect(body.files.map((/** @type {any} */ file) => file.source_email)).toEqual([
      { deleted: true },
      { deleted: true },
    ]);
  });
  it('does not look for emails when no file came from one', async () => {
    const sql = createMockSql([[PUBLIC_ROW]]);
    await listFiles(sql, USER, new URL('https://x/files'));
    expect(sql.calls).toHaveLength(1);
  });
  it('refuses q together with a folder, which a search does not look at', async () => {
    const sql = createMockSql();
    const response = await listFiles(
      sql,
      USER,
      new URL(`https://x/files?q=notes&folder=${FOLDER_ID}`),
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('uploadFile', () => {
  it('registers cleanup before writing bytes, then stores metadata and returns the row', async () => {
    const env = { FILES: r2() };
    const sql = createMockSql([[], [PUBLIC_ROW]]);
    const response = await uploadFile(uploadRequest(), sql, USER, env, allow);
    await expectContractResponse('files.upload', response);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ file: PUBLIC_FILE });
    expect(env.FILES.put).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^${USER}/[0-9a-f-]{36}$`)),
      expect.any(ArrayBuffer),
      { httpMetadata: { contentType: 'application/pdf' } },
    );
    expect(sql.calls[0].text).toContain('INSERT INTO object_cleanup_jobs');
    expect(sql.mock.invocationCallOrder[0]).toBeLessThan(env.FILES.put.mock.invocationCallOrder[0]);
    expect(sql.calls[1].text).toContain('INSERT INTO document_files');
    expect(sql.calls[1].values).toEqual(
      expect.arrayContaining([USER, null, 'notes.pdf', 'application/pdf', 10]),
    );
  });

  it('prefers the sniffed type over the client type', async () => {
    const env = { FILES: r2() };
    await uploadFile(
      uploadRequest({ name: 'x.bin', type: 'text/plain', bytes: pngBytes() }),
      createMockSql([[], [PUBLIC_ROW]]),
      USER,
      env,
      allow,
    );
    expect(env.FILES.put.mock.calls[0][2]).toEqual({ httpMetadata: { contentType: 'image/png' } });
  });

  it('falls back to octet-stream when the client type is missing and nothing sniffs', async () => {
    const env = { FILES: r2() };
    await uploadFile(
      uploadRequest({ name: 'x.bin', type: '', bytes: new Uint8Array([1, 2, 3]) }),
      createMockSql([[], [PUBLIC_ROW]]),
      USER,
      env,
      allow,
    );
    expect(env.FILES.put.mock.calls[0][2]).toEqual({
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  });

  it('validates the folder belongs to the caller', async () => {
    const env = { FILES: r2() };
    const response = await uploadFile(
      uploadRequest({ folder: FOLDER_ID }),
      createMockSql([[]]),
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(404);
    expect(env.FILES.put).not.toHaveBeenCalled();
  });

  it('records the email attachment a saved file is a copy of', async () => {
    const env = { FILES: r2() };
    const sql = createMockSql([
      [{ message_id: MESSAGE_ID }],
      [],
      [],
      [],
      [SAVED_ROW],
      [MESSAGE_ROW],
    ]);
    const response = await uploadFile(
      uploadRequest({ source: ATTACHMENT_ID }),
      sql,
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      file: { ...PUBLIC_ROW, source_email: SOURCE_EMAIL },
    });
    expect(sql.calls[0].text).toContain('FROM attachments');
    expect(sql.calls[0].values).toEqual([ATTACHMENT_ID, USER]);
    expect(sql.calls[4].text).toContain('INSERT INTO document_files');
    expect(sql.calls[4].values).toEqual(expect.arrayContaining([ATTACHMENT_ID, MESSAGE_ID]));
  });

  it('looks for a copy again, one save of an attachment at a time, before storing the row', async () => {
    const sql = createMockSql([
      [{ message_id: MESSAGE_ID }],
      [],
      [],
      [],
      [SAVED_ROW],
      [MESSAGE_ROW],
    ]);
    await uploadFile(uploadRequest({ source: ATTACHMENT_ID }), sql, USER, { FILES: r2() }, allow);
    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.controlCalls).toHaveLength(1);
    expect(sql.controlCalls[0].values).toEqual([USER, ATTACHMENT_ID]);
    expect(sql.calls[3].text).toContain('folder_id IS NOT DISTINCT FROM');
    expect(sql.calls[3].values).toEqual([USER, ATTACHMENT_ID, null]);
  });

  it('makes no second copy when another save of the attachment lands first', async () => {
    const env = { FILES: r2() };
    // The first look finds nothing; by the time this save holds the lock,
    // the other one has stored its row.
    const sql = createMockSql([[{ message_id: MESSAGE_ID }], [], [], [SAVED_ROW], [MESSAGE_ROW]]);
    const response = await uploadFile(
      uploadRequest({ source: ATTACHMENT_ID }),
      sql,
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Already saved there',
      file: { ...PUBLIC_ROW, source_email: SOURCE_EMAIL },
    });
    expect(sql.calls.some((call) => call.text.includes('INSERT INTO document_files'))).toBe(false);
    const [storedKey] = env.FILES.put.mock.calls[0];
    expect(env.FILES.delete).toHaveBeenCalledWith(storedKey);
  });

  it('takes no lock for a file uploaded from the device', async () => {
    const sql = createMockSql([[], [PUBLIC_ROW]]);
    await uploadFile(uploadRequest(), sql, USER, { FILES: r2() }, allow);
    expect(sql.begin).not.toHaveBeenCalled();
    expect(sql.controlCalls).toHaveLength(0);
  });

  it('stores no source for a file uploaded from the device', async () => {
    const sql = createMockSql([[], [PUBLIC_ROW]]);
    await uploadFile(uploadRequest(), sql, USER, { FILES: r2() }, allow);
    expect(sql.calls[1].values.slice(-2)).toEqual([null, null]);
  });

  it("refuses an attachment of an email that is not the caller's", async () => {
    const env = { FILES: r2() };
    const response = await uploadFile(
      uploadRequest({ source: ATTACHMENT_ID }),
      createMockSql([[]]),
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Attachment not found' });
    expect(env.FILES.put).not.toHaveBeenCalled();
  });

  it('rejects a malformed source attachment id', async () => {
    const sql = createMockSql();
    const response = await uploadFile(
      uploadRequest({ source: 'nope' }),
      sql,
      USER,
      { FILES: r2() },
      allow,
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('makes no second copy of an attachment already saved in that folder', async () => {
    const env = { FILES: r2() };
    const existing = { ...SAVED_ROW, folder_id: FOLDER_ID };
    const sql = createMockSql([
      [{ id: FOLDER_ID }],
      [{ message_id: MESSAGE_ID }],
      [existing],
      [MESSAGE_ROW],
    ]);
    const response = await uploadFile(
      uploadRequest({ source: ATTACHMENT_ID, folder: FOLDER_ID }),
      sql,
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Already saved there',
      file: { ...PUBLIC_ROW, folder_id: FOLDER_ID, source_email: SOURCE_EMAIL },
    });
    expect(sql.calls[2].text).toContain('folder_id IS NOT DISTINCT FROM');
    expect(sql.calls[2].values).toEqual([USER, ATTACHMENT_ID, FOLDER_ID]);
    expect(env.FILES.put).not.toHaveBeenCalled();
  });

  it('deletes the object when the row insert fails', async () => {
    const env = { FILES: r2() };
    const sql = createMockSql();
    sql.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('insert failed'));
    const response = await uploadFile(uploadRequest(), sql, USER, env, allow);
    expect(response.status).toBe(500);
    expect(env.FILES.delete).toHaveBeenCalledWith(env.FILES.put.mock.calls[0][0]);
  });

  it('rejects an oversized declared body before reading it', async () => {
    const request = new Request('https://x/files', {
      method: 'POST',
      headers: { 'Content-Length': String(MAX_FILE_BYTES + 1_000_000) },
      body: 'x',
    });
    const response = await uploadFile(request, createMockSql(), USER, { FILES: r2() }, allow);
    expect(response.status).toBe(413);
  });

  it('rejects an oversized file after reading it', async () => {
    const env = { FILES: r2() };
    const big = new Uint8Array(MAX_FILE_BYTES + 1);
    const response = await uploadFile(
      uploadRequest({ bytes: big }),
      createMockSql(),
      USER,
      env,
      allow,
    );
    expect(response.status).toBe(413);
    expect(env.FILES.put).not.toHaveBeenCalled();
  });

  it('rejects a request with no file field', async () => {
    const response = await uploadFile(
      uploadRequest({ field: 'other' }),
      createMockSql(),
      USER,
      { FILES: r2() },
      allow,
    );
    expect(response.status).toBe(400);
  });

  it('answers 429 when the rate limit refuses', async () => {
    const response = await uploadFile(
      uploadRequest(),
      createMockSql(),
      USER,
      { FILES: r2() },
      { allowRequest: async () => false },
    );
    expect(response.status).toBe(429);
  });

  it('answers 503 without a bucket binding', async () => {
    const response = await uploadFile(uploadRequest(), createMockSql(), USER, {}, allow);
    expect(response.status).toBe(503);
  });
});

describe('getFile', () => {
  it('returns the row', async () => {
    const response = await getFile(createMockSql([[PUBLIC_ROW]]), USER, FILE_ID);
    await expectContractResponse('files.get', response);
    expect(await response.json()).toEqual({ file: PUBLIC_FILE });
  });
  it('404s for a missing or foreign id', async () => {
    const response = await getFile(createMockSql([[]]), USER, FILE_ID);
    expect(response.status).toBe(404);
  });
});

describe('getFileContent', () => {
  it('streams the object inline for a PDF with private caching', async () => {
    const env = { FILES: r2() };
    env.FILES.get.mockResolvedValue({
      body: new Blob(['hello']).stream(),
      size: 5,
      httpMetadata: { contentType: 'application/pdf' },
    });
    const response = await getFileContent(createMockSql([[ROW]]), USER, FILE_ID, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/pdf');
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(response.headers.get('Content-Disposition')).toContain('inline; filename="notes.pdf"');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.text()).toBe('hello');
    expect(env.FILES.get).toHaveBeenCalledWith(ROW.object_key);
  });

  it('serves anything else as an attachment', async () => {
    const env = { FILES: r2() };
    env.FILES.get.mockResolvedValue({ body: new Blob(['x']).stream(), size: 1, httpMetadata: {} });
    const sql = createMockSql([[{ ...ROW, name: 'a.zip', mime_type: 'application/zip' }]]);
    const response = await getFileContent(sql, USER, FILE_ID, env);
    expect(response.headers.get('Content-Disposition')).toContain('attachment;');
    expect(response.headers.get('Content-Type')).toBe('application/zip');
  });

  it('404s when the row is missing', async () => {
    const response = await getFileContent(createMockSql([[]]), USER, FILE_ID, { FILES: r2() });
    expect(response.status).toBe(404);
  });

  it('404s when the object is missing', async () => {
    const env = { FILES: r2() };
    env.FILES.get.mockResolvedValue(null);
    const response = await getFileContent(createMockSql([[ROW]]), USER, FILE_ID, env);
    expect(response.status).toBe(404);
  });

  function mockImages(outputImpl) {
    const response = vi.fn(({ headers }) => {
      const h = new Headers(headers);
      h.set('Content-Type', 'image/webp');
      return new Response('webp-bytes', { status: 200, headers: h });
    });
    const output = vi.fn(outputImpl ?? (async () => ({ response })));
    const transform = vi.fn(() => ({ output }));
    const input = vi.fn(() => ({ transform }));
    return { input, transform, output, response };
  }

  it('returns a 320x320 WebP thumbnail when ?thumbnail=1 is set on a JPEG', async () => {
    const images = mockImages();
    const env = { FILES: r2(), IMAGES: /** @type {any} */ (images) };
    const body = new Blob(['jpeg-bytes']).stream();
    env.FILES.get.mockResolvedValue({ body, size: 10 });
    const sql = createMockSql([[{ ...ROW, name: 'photo.jpg', mime_type: 'image/jpeg' }]]);
    const url = new URL(`https://cookie.test/files/${FILE_ID}/content?thumbnail=1`);

    const response = await getFileContent(sql, USER, FILE_ID, env, url);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    expect(response.headers.get('Content-Disposition')).toContain('inline; filename="photo.jpg"');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await response.text()).toBe('webp-bytes');
    expect(images.input).toHaveBeenCalledWith(body);
    expect(images.transform).toHaveBeenCalledWith({ width: 320, height: 320, fit: 'cover' });
    expect(images.output).toHaveBeenCalledWith({ format: 'image/webp', quality: 82 });
  });

  it('leaves GIFs, PDFs, and non-thumbnail requests untouched', async () => {
    const images = mockImages();
    const env = { FILES: r2(), IMAGES: /** @type {any} */ (images) };
    const thumbUrl = new URL(`https://cookie.test/files/${FILE_ID}/content?thumbnail=1`);

    env.FILES.get.mockResolvedValueOnce({ body: new Blob(['gif']).stream(), size: 3 });
    const gif = await getFileContent(
      createMockSql([[{ ...ROW, name: 'anim.gif', mime_type: 'image/gif' }]]),
      USER,
      FILE_ID,
      env,
      thumbUrl,
    );
    expect(gif.headers.get('Content-Type')).toBe('image/gif');

    env.FILES.get.mockResolvedValueOnce({ body: new Blob(['pdf']).stream(), size: 3 });
    const pdf = await getFileContent(createMockSql([[ROW]]), USER, FILE_ID, env, thumbUrl);
    expect(pdf.headers.get('Content-Type')).toBe('application/pdf');

    env.FILES.get.mockResolvedValueOnce({ body: new Blob(['jpg']).stream(), size: 3 });
    const full = await getFileContent(
      createMockSql([[{ ...ROW, name: 'photo.jpg', mime_type: 'image/jpeg' }]]),
      USER,
      FILE_ID,
      env,
      new URL(`https://cookie.test/files/${FILE_ID}/content`),
    );
    expect(full.headers.get('Content-Type')).toBe('image/jpeg');
    expect(images.input).not.toHaveBeenCalled();
  });

  it('falls back to the original object if image transformation fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const images = mockImages(async () => {
      throw new Error('quota exceeded');
    });
    const env = { FILES: r2(), IMAGES: /** @type {any} */ (images) };
    env.FILES.get
      .mockResolvedValueOnce({ body: new Blob(['orig']).stream(), size: 4 })
      .mockResolvedValueOnce({ body: new Blob(['orig']).stream(), size: 4 });
    const sql = createMockSql([[{ ...ROW, name: 'photo.png', mime_type: 'image/png' }]]);
    const url = new URL(`https://cookie.test/files/${FILE_ID}/content?thumbnail=1`);

    const response = await getFileContent(sql, USER, FILE_ID, env, url);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(await response.text()).toBe('orig');
    expect(env.FILES.get).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe('updateFile', () => {
  it('keeps the link to its email when a saved file is renamed', async () => {
    const sql = createMockSql([[{ ...SAVED_ROW, name: 'lease.pdf' }], [MESSAGE_ROW]]);
    const response = await updateFile(sql, USER, FILE_ID, { name: 'lease.pdf' });
    expect(await response.json()).toEqual({
      file: { ...PUBLIC_ROW, name: 'lease.pdf', source_email: SOURCE_EMAIL },
    });
  });
  it('renames', async () => {
    const sql = createMockSql([[{ ...PUBLIC_ROW, name: 'renamed.pdf' }]]);
    const response = await updateFile(sql, USER, FILE_ID, { name: '  renamed.pdf ' });
    expect((await response.json()).file.name).toBe('renamed.pdf');
    expect(sql.calls[0].text).toContain('SET(name)');
    expect(sql.calls[1].text).toContain('UPDATE document_files');
  });
  it('moves to an owned folder', async () => {
    const sql = createMockSql([[{ id: FOLDER_ID }], [{ ...PUBLIC_ROW, folder_id: FOLDER_ID }]]);
    const response = await updateFile(sql, USER, FILE_ID, { folder: FOLDER_ID });
    expect((await response.json()).file.folder_id).toBe(FOLDER_ID);
  });
  it('moves to the root with folder null', async () => {
    const response = await updateFile(createMockSql([[PUBLIC_ROW]]), USER, FILE_ID, {
      folder: null,
    });
    await expectContractResponse('files.update', response);
    expect(response.status).toBe(200);
  });
  it('refuses a foreign folder', async () => {
    const response = await updateFile(createMockSql([[]]), USER, FILE_ID, { folder: FOLDER_ID });
    expect(response.status).toBe(404);
  });
  it('refuses an empty name and an empty body', async () => {
    expect((await updateFile(createMockSql(), USER, FILE_ID, { name: '   ' })).status).toBe(400);
    expect((await updateFile(createMockSql(), USER, FILE_ID, {})).status).toBe(400);
  });
  it('404s when nothing was updated', async () => {
    const response = await updateFile(createMockSql([[]]), USER, FILE_ID, { name: 'x' });
    expect(response.status).toBe(404);
  });
});

describe('deleteFile', () => {
  it('moves the file metadata into recycle_bin and keeps R2 bytes for restore', async () => {
    const sql = createMockSql([[ROW]]);
    const response = await deleteFile(sql, USER, FILE_ID);
    expect(response.status).toBe(204);
    expect(sql.calls[0].text).toContain('DELETE FROM document_files');
    expect(sql.calls[0].text).toContain('INSERT INTO recycle_bin');
  });
  it('404s for a missing row', async () => {
    const response = await deleteFile(createMockSql([[]]), USER, FILE_ID);
    expect(response.status).toBe(404);
  });
});
