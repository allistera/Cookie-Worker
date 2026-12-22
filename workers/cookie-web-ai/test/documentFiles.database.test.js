import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { documentFileInputs } from '../src/documentFiles.js';

describe.skipIf(!hasTestDatabase())('Document AI file ownership', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('document ai files');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('only reads owned uploads and live images from the snapshot', async () => {
    const owner = await insertUser(sql);
    const other = await insertUser(sql);
    const own = crypto.randomUUID();
    const foreign = crypto.randomUUID();
    const path = `documents/${owner}/removed.png`;
    await sql`INSERT INTO document_files (id, user_id, name, size_bytes, object_key, mime_type)
      VALUES (${own},${owner},'own.txt',4,${owner + '/one'},'text/plain'),
             (${foreign},${other},'foreign.txt',6,${other + '/two'},'text/plain')`;
    await sql`INSERT INTO document_images (user_id,pathname,deleting_at)
      VALUES (${owner},${path},now())`;
    const get = vi.fn(async () => ({ body: new Response('read').body, size: 4 }));
    const read = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network request'));
    try {
      const result = await documentFileInputs(
        sql,
        owner,
        [
          {
            type: 'paragraph',
            data: {
              text: `<a href="/documents/file/${own}">Notes</a> <a href="/documents/file/${foreign}">Other</a>`,
            },
          },
          {
            type: 'image',
            data: { file: { url: `https://store.private.blob.vercel-storage.com/${path}` } },
          },
        ],
        { FILES: /** @type {any} */ ({ get }), BLOB_READ_WRITE_TOKEN: 'test' },
        true,
      );
      expect(get.mock.calls).toEqual([[owner + '/one']]);
      expect(read).not.toHaveBeenCalled();
      expect(result?.sources.map((s) => s.status)).toEqual([
        'included',
        'unavailable',
        'unavailable',
      ]);
      expect(JSON.stringify(result)).not.toContain('foreign.txt');
    } finally {
      read.mockRestore();
    }
  });
});
