import { Buffer } from 'node:buffer';
import { get } from '@vercel/blob';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureOpenAi } from '../../../shared/openai.js';
import { handleDocumentChat } from '../src/documentChat.js';

vi.mock('@vercel/blob', () => ({ get: vi.fn() }));

const owner = crypto.randomUUID();
const docId = crypto.randomUUID();
const pathname = `documents/${owner}/garden.png`;
const host = 'https://store.private.blob.vercel-storage.com/';
const image = (url = host + pathname) => ({
  type: 'image',
  data: { file: { url }, caption: 'Planting plan' },
});
const para = (text) => ({ type: 'paragraph', data: { text } });
const link = (id) => `<a href="/documents/file/${id}">File</a>`;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const answer = { reply: 'A plan', proposal: null };

function upload(name, data, mime_type = 'application/octet-stream') {
  const id = crypto.randomUUID();
  const bytes = Buffer.from(data);
  return { id, name, mime_type, object_key: owner + '/' + id, size_bytes: bytes.length, bytes };
}

/** @param {any[]} [files] @param {any[]} [images] */
function setup(files = [], images = []) {
  const sql = vi.fn(async ([query]) => {
    if (query.includes('FROM document_files')) return files;
    if (query.includes('FROM document_images')) return images;
    return [{ id: docId }];
  });
  const read = vi.fn(async (key) => {
    const file = files.find((item) => item.object_key === key);
    // Images are not in the bucket here, so they are read from Blob.
    if (!file || file.missing) return null;
    return { body: new Response(file.bytes).body, size: file.bytes.length };
  });
  const api = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ output_text: JSON.stringify(answer) }));
  const env = {
    OPENAI_API_KEY: 'test',
    FILES: { get: read },
    BLOB_READ_WRITE_TOKEN: 'storage-secret',
  };
  const chat = (blocks, extra = {}, quota = async () => /** @type {Response|null} */ (null)) =>
    handleDocumentChat(
      /** @type {any} */ (sql),
      owner,
      {
        instruction: 'Describe the plan',
        document: { id: docId, title: 'Garden', blocks },
        includeFiles: true,
        ...extra,
      },
      /** @type {any} */ (env),
      quota,
    );
  const payload = () => JSON.parse(String(api.mock.calls[0][1]?.body));
  return { chat, read, sql, api, payload };
}

afterEach(() => {
  configureOpenAi({});
  vi.restoreAllMocks();
  vi.mocked(get).mockReset();
});

describe('Document AI sources', () => {
  it('sends owned image pixels, PDF bytes and UTF-8 text with block labels once, retaining the original blocks for edits', async () => {
    const pdf = upload('Estimate.pdf', '%PDF-1.6 test');
    const notes = upload('planting.md', 'Tulips in May');
    const { chat, api, read, payload } = setup([pdf, notes], [{ pathname }]);
    vi.mocked(get).mockResolvedValue(
      /** @type {any} */ ({ stream: new Response(png).body, blob: { size: png.length } }),
    );
    const blocks = [
      image(),
      para(link(pdf.id)),
      {
        type: 'list',
        data: { items: [{ content: link(pdf.id), items: [{ content: link(notes.id) }] }] },
      },
      image(),
    ];
    const proposal = {
      title: 'Plan',
      parts: blocks.map((_, i) => ({ existingBlock: 'b' + i, markdown: null })),
    };
    api.mockResolvedValue(Response.json({ output_text: JSON.stringify({ ...answer, proposal }) }));
    const response = await chat(blocks);
    const result = /** @type {any} */ (await response.json());
    expect(response.status).toBe(200);
    expect(result.proposal.blocks).toEqual(blocks);
    expect(read.mock.calls.map(([key]) => key)).toEqual([
      pathname,
      pdf.object_key,
      notes.object_key,
    ]);
    expect(get).toHaveBeenCalledExactlyOnceWith(
      pathname,
      expect.objectContaining({ access: 'private', token: 'storage-secret' }),
    );
    expect(result.sources.map((s) => s.blocks)).toEqual([['b0', 'b3'], ['b1', 'b2'], ['b2']]);
    expect(result.sources.every((s) => s.status === 'included')).toBe(true);
    const body = payload();
    expect(api.mock.calls[0][1]?.headers).not.toHaveProperty('cf-aig-collect-log-payload');
    expect(body.store).toBe(false);
    expect(JSON.stringify(body)).not.toContain('storage-secret');
    expect(JSON.stringify(body)).not.toContain(pathname);
    const parts = body.input[1].content;
    expect(JSON.parse(parts[0].text).document.blocks[0]).toMatchObject({
      ref: 'b0',
      data: { caption: 'Planting plan' },
    });
    expect(parts[2]).toMatchObject({
      type: 'input_image',
      image_url: 'data:image/png;base64,' + png.toString('base64'),
    });
    expect(parts[4]).toEqual({
      type: 'input_file',
      filename: 'document.pdf',
      file_data: 'data:application/pdf;base64,' + pdf.bytes.toString('base64'),
    });
    expect(JSON.parse(parts[6].text)).toEqual({ fileText: 'Tulips in May' });
    expect(JSON.stringify(result)).not.toContain('base64');
    expect(JSON.stringify(result)).not.toContain('Tulips in May');
  });

  it('disables gateway payload logs and cache for file requests and text-only follow-ups', async () => {
    configureOpenAi({ CLOUDFLARE_ACCOUNT_ID: 'test', AI_GATEWAY_ID: 'cookie' });
    const file = upload('notes.md', 'Private notes');
    const { chat, api } = setup([file]);
    api.mockImplementation(async () => Response.json({ output_text: JSON.stringify(answer) }));
    for (const includeFiles of [true, false]) {
      expect((await chat([para(link(file.id))], { includeFiles })).status).toBe(200);
      const request = api.mock.calls.at(-1)?.[1];
      expect(request?.headers).toMatchObject({
        'cf-aig-collect-log-payload': 'false',
        'cf-aig-skip-cache': 'true',
      });
      expect(JSON.parse(String(request?.body))).not.toHaveProperty('privatePayload');
    }
  });

  it('does not fetch external URLs, another account’s image or links in the prompt, code or history', async () => {
    const file = upload('private.txt', 'no');
    const { chat, read, api, sql, payload } = setup([file]);
    const response = await chat(
      [
        image('https://outside.test/image.png'),
        image(host + 'documents/other/garden.png'),
        para(`<a href="https://elsewhere.test/documents/file/${file.id}">external</a>`),
        { type: 'code', data: { code: link(file.id) } },
      ],
      { instruction: link(file.id), history: [{ role: 'user', content: link(file.id) }] },
    );
    expect(response.status).toBe(200);
    expect(sql).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(typeof payload().input[1].content).toBe('string');
  });

  it.each([false, undefined])(
    'sends no attachments without an explicit request (%s)',
    async (includeFiles) => {
      const { chat, read, sql, payload } = setup();
      const response = await chat([image(), para(link(crypto.randomUUID()))], { includeFiles });
      expect(await response.json()).not.toHaveProperty('sources');
      expect(sql).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(JSON.stringify(payload())).not.toContain(pathname);
    },
  );

  it('rejects invalid preferences and checks the quota before resolving files', async () => {
    const { chat, sql, api } = setup();
    expect((await chat([image()], { includeFiles: 'false' })).status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
    expect(
      (await chat([image()], {}, async () => new Response(null, { status: 429 }))).status,
    ).toBe(429);
    expect(sql).toHaveBeenCalledTimes(1);
    expect(api).not.toHaveBeenCalled();
  });

  it('reports skipped content, bounds file count and size, and still sends a supported spreadsheet', async () => {
    const rows = [
      { ...upload('big.pdf', ''), size_bytes: 7 * 1024 * 1024 },
      upload('empty.txt', ''),
      upload('zip.zip', 'PK'),
      { ...upload('gone.txt', 'gone'), missing: true },
      upload('budget.xlsx', Buffer.from([80, 75, 3, 4])),
      upload('large.txt', 'a'.repeat(100001)),
      upload('tail.txt', 'ignored'),
    ];
    const { chat, read, payload } = setup(rows);
    const blocks = rows.map(({ id }) =>
      para('https://mail.infinitywave.online/documents/file/' + id),
    );
    const response = await chat(blocks);
    const result = /** @type {any} */ (await response.json());
    expect(result.moreFilesSkipped).toBe(true);
    expect(result.sources.map((s) => s.status)).toEqual([
      'too_large',
      'unsupported',
      'unsupported',
      'unavailable',
      'included',
      'too_large',
    ]);
    expect(read).not.toHaveBeenCalledWith(rows[0].object_key);
    expect(read).not.toHaveBeenCalledWith(rows[6].object_key);
    expect(payload().input[1].content[2]).toMatchObject({
      type: 'input_file',
      filename: 'document.xlsx',
    });
  });

  it('reads an uploaded image once across file blocks, preview links and captions', async () => {
    const file = upload('snapshot.png', png);
    const { chat, read, payload } = setup([file]);
    const response = await chat([
      { type: 'file', data: { fileId: file.id } },
      { type: 'attaches', data: { file: { id: file.id } } },
      { type: 'linkTool', data: { link: '/documents/file/' + file.id } },
      { type: 'image', data: { caption: link(file.id) } },
    ]);
    expect(await response.json()).toMatchObject({
      sources: [
        { name: file.name, blocks: ['b0', 'b1', 'b2', 'b3'], status: 'included' },
        { status: 'unavailable' },
      ],
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(payload().input[1].content[2].type).toBe('input_image');
  });

  it('uses the first six distinct references in reading order, skipping code and misleading labels', async () => {
    const files = Array.from({ length: 7 }, (_, i) => upload(i + '.txt', 'Meeting notes'));
    const { chat, read } = setup(files);
    const last = '/documents/file/' + files[6].id;
    const response = await chat([
      para(
        [
          '<code>' + last + '</code>',
          '<a href="https://elsewhere.test/">' + last + '</a>',
          '/documents/file/' + files[0].id,
          ...files.slice(1).map((file) => link(file.id)),
        ].join(' '),
      ),
    ]);
    expect(await response.json()).toMatchObject({
      moreFilesSkipped: true,
      sources: files.slice(0, 6).map(({ name }) => ({ name, status: 'included' })),
    });
    expect(read).not.toHaveBeenCalledWith(files[6].object_key);
  });

  it.each([true, false])(
    'keeps file links in rewrites with includeFiles=%s',
    async (includeFiles) => {
      const file = upload('notes.md', 'Notes');
      const { chat, api } = setup([file]);
      api.mockResolvedValue(
        Response.json({
          output_text: JSON.stringify({
            reply: 'Rewritten',
            proposal: { title: 'Draft', parts: [{ existingBlock: null, markdown: 'Plain text' }] },
          }),
        }),
      );
      const response = await chat([para(link(file.id))], { includeFiles });
      expect(response.status).toBe(502);
      expect(await response.json()).not.toHaveProperty('proposal');
    },
  );

  it('skips inaccessible storage, invalid text, unsupported media and over-budget files independently', async () => {
    const rows = [
      upload('one.txt', 'a'.repeat(60000)),
      upload('two.txt', 'b'.repeat(60000)),
      upload('bad.txt', Buffer.from([255, 254, 0])),
      upload('animated.gif', 'GIF89aNETSCAPE2.0'),
      upload('sheet.xlsx', 'txt'),
    ];
    const { chat, payload } = setup(rows, [{ pathname }]);
    vi.mocked(get).mockRejectedValue(new Error('storage-secret'));
    const response = await chat([
      image(),
      { type: 'table', data: { content: [rows.map((r) => link(r.id))] } },
    ]);
    const result = /** @type {any} */ (await response.json());
    expect(result.sources.map((s) => s.status)).toEqual([
      'unavailable',
      'included',
      'too_large',
      'unsupported',
      'unsupported',
      'unsupported',
    ]);
    expect(JSON.stringify(payload())).not.toContain('storage-secret');
  });

  it('offers text-only retry if the provider refuses a file without exposing its error', async () => {
    const file = upload('budget.pdf', '%PDF-invalid');
    const { chat, api } = setup([file]);
    api.mockResolvedValue(Response.json({ error: { message: 'private data' } }, { status: 400 }));
    const response = await chat([para(link(file.id))]);
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(text).toContain('turned off');
    expect(text).not.toContain('private data');
  });
});
