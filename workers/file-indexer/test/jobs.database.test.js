import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { get } from '@vercel/blob';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { handleSearch } from '../../cookie-web-search/src/search.js';
import { searchFiles } from '../../cookie-web-search/src/files.js';
import { getAttachmentLibrary } from '../../cookie-web-messages/src/attachmentLibrary.js';
import { listFiles } from '../../cookie-web-tasks/src/files/files.js';
import { processBatch } from '../src/jobs.js';

vi.mock('@vercel/blob', () => ({ get: vi.fn() }));

describe.skipIf(!hasTestDatabase())('search inside files on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  const object_key = owner + '/upload';
  const env = /** @type {any} */ ({
    // Holds uploads only, so the attachment is read from Blob.
    FILES: {
      get: vi.fn(async (/** @type {string} */ key) =>
        key.startsWith(owner + '/') ? { size: 1, body: new Response('u').body } : null,
      ),
    },
    BLOB_READ_WRITE_TOKEN: 'private',
  });
  beforeAll(async () => {
    db = await createMigratedDatabase('file indexing');
    sql = postgres(db.url, { onnotice: () => undefined });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('finds content from both stores, enforces visibility and clears deleted text', async () => {
    const thread_id = await insertThread(sql, { user_id: owner });
    const messageId = await insertMessage(sql, {
      thread_id,
      user_id: owner,
      screening_status: 'allowed',
    });
    const [file] = await sql`INSERT INTO document_files (user_id,name,size_bytes,object_key)
      VALUES (${owner},'book.DOCX',1,${object_key}) RETURNING id`;
    const [attachment] =
      await sql`INSERT INTO attachments (message_id,filename,content_type,blob_url)
      VALUES (${messageId},'Receipt','application/pdf; version=1.6','https://cookie.private.blob.vercel-storage.com/mail/one') RETURNING id`;
    await sql`INSERT INTO attachments (message_id,filename,blob_url)
      VALUES (${messageId},'other.png','https://cookie.private.blob.vercel-storage.com/mail/two')`;
    vi.mocked(get).mockResolvedValueOnce(
      /** @type {any} */ ({ stream: new Response('a').body, blob: { size: 1 } }),
    );
    const result = await processBatch(sql, env, async (bytes) => ({
      pages:
        bytes[0] === 117
          ? [{ page: null, text: 'preface '.repeat(748) + 'apple orchard delivery by noon' }]
          : [
              { page: 3, text: 'Apple orchard delivery 4729' },
              { page: 6, text: 'apple orchard' },
            ],
      next: null,
      scanned: 0,
    }));
    expect(result).toEqual({ processed: 2, failed: 0 });
    expect(env.FILES.get).toHaveBeenCalledWith(object_key);
    expect(get).toHaveBeenCalledWith('mail/one', expect.objectContaining({ access: 'private' }));
    const url = new URL('https://cookie.test/search?q=orchard+delivery&scope=files');
    const matches = await expectContractResponse(
      'search.results',
      await handleSearch(sql, owner, url, {}),
    );
    expect(matches.results).toHaveLength(2);
    expect(matches.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'file',
          id: file.id,
          page: null,
          messageId: null,
          snippet: expect.stringContaining('by noon'),
        }),
        expect.objectContaining({
          type: 'file',
          id: attachment.id,
          page: 3,
          messageId,
          snippet: 'Apple orchard delivery 4729',
        }),
      ]),
    );
    expect(await searchFiles(sql, other, 'orchard')).toEqual([]);
    expect(
      await searchFiles(sql, owner, 'What does the PDF say about the orchard delivery?', {
        assistant: true,
        mailOnly: true,
      }),
    ).toMatchObject([{ messageId, page: 3 }]);
    expect(await (await listFiles(sql, owner, url)).json()).toMatchObject({
      files: [{ id: file.id }],
    });
    expect(await (await getAttachmentLibrary(sql, owner, url)).json()).toMatchObject({
      attachments: [{ id: attachment.id }],
    });
    const visible = () => searchFiles(sql, owner, '4729');
    await sql`UPDATE messages SET is_deleted=true WHERE id=${messageId}`;
    expect(await visible()).toEqual([]);
    await sql`UPDATE messages SET is_deleted=false,screening_status='held' WHERE id=${messageId}`;
    expect(await visible()).toEqual([]);
    await sql`UPDATE messages SET screening_status='allowed' WHERE id=${messageId}`;
    expect(await visible()).toHaveLength(1);
    await sql`INSERT INTO message_ai (message_id,spam_verdict) VALUES (${messageId},'spam')`;
    expect(await visible()).toEqual([]);
    await sql`DELETE FROM messages WHERE id=${messageId}`;
    await sql`DELETE FROM document_files WHERE id=${file.id}`;
    expect(await sql`SELECT * FROM file_search_chunks`).toHaveLength(0);
  });

  it('resumes scans, rejects a stale write after replacement and bounds retries', async () => {
    const [file] = await sql`INSERT INTO document_files (user_id,name,size_bytes,object_key)
      VALUES (${owner},'scan.pdf',1,${owner + '/scan'}) RETURNING id`;
    await processBatch(sql, env, async () => ({
      pages: [{ page: 1, text: 'First' }],
      next: 2,
      scanned: 2,
    }));
    expect(await searchFiles(sql, owner, 'first')).toHaveLength(1);
    const extractor = vi.fn(async (_bytes, _start) => {
      await sql`UPDATE document_files SET object_key=${owner + '/replacement'} WHERE id=${file.id}`;
      return { pages: [{ page: 3, text: 'obsolete' }], next: null, scanned: 1 };
    });
    await processBatch(sql, env, extractor);
    expect(extractor).toHaveBeenCalledWith(expect.any(Uint8Array), 2, false);
    expect(await sql`SELECT * FROM file_search_chunks`).toHaveLength(0);
    for (let i = 0; i < 3; i++) {
      await sql`UPDATE file_search_items SET next_attempt_at=now()`;
      expect(
        (
          await processBatch(sql, env, async () => {
            throw new Error('unreadable');
          })
        ).failed,
      ).toBe(1);
    }
    expect(await sql`SELECT attempts,next_attempt_at FROM file_search_items`).toMatchObject([
      { attempts: 3, next_attempt_at: null },
    ]);
  });
});
