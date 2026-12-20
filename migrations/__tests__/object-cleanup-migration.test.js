import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createDatabaseBefore, hasTestDatabase } from '../../test/database/index.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PATH = `documents/${USER}/existing-image-XYZ.png`;
const IMAGE_URL = `https://store.private.blob.vercel-storage.com/${PATH}`;
const blocks = [{ type: 'image', data: { file: { url: IMAGE_URL }, caption: '' } }];

describe.skipIf(!hasTestDatabase())(
  '0103/0104 object lifecycle and delivery migration on PostgreSQL',
  () => {
    let db;
    let sql;
    let backfill;
    let legacyDeliveries;

    beforeAll(async () => {
      // Rows from before 0103, then 0103 and 0104, then what they left, then
      // every later migration.
      db = await createDatabaseBefore('object cleanup', '0103_durable_object_cleanup.sql');
      sql = postgres(db.url, { max: 2, onnotice: () => {} });
      await insertUser(sql, { id: USER });
      await sql`INSERT INTO documents (user_id, blocks) VALUES (${USER}, ${sql.json(blocks)})`;
      await sql`INSERT INTO document_templates (user_id, title, blocks) VALUES (${USER}, 'Template', ${sql.json(blocks)})`;
      await sql`INSERT INTO scheduled_sends (user_id, to_addresses, body_text, scheduled_for, subject, status, attempts)
      SELECT ${USER}, 'to@example.com', '', now(), label, status, attempts FROM (VALUES
      ('fresh-pending', 'pending', 0),
      ('attempted-pending', 'pending', 1),
      ('leased', 'sending', 0),
      ('unattempted-failed', 'failed', 0),
      ('exhausted-failed', 'failed', 5),
      ('confirmed-sent', 'sent', 1)) AS legacy(label, status, attempts)`;
      db.migrateRest({ before: '0105_private_inbox_broadcasts.sql' });
      legacyDeliveries =
        await sql`SELECT subject AS label, status FROM scheduled_sends ORDER BY subject`;
      backfill = {
        images: await sql`SELECT pathname, unreferenced_at FROM document_images`,
        refs: await sql`SELECT source_kind, pathname FROM document_image_references ORDER BY source_kind`,
      };
      db.migrateRest();
    }, 180_000);

    beforeEach(async () => {
      await sql`TRUNCATE users, object_cleanup_jobs, document_images, document_image_references, object_cleanup_cursors CASCADE`;
      await insertUser(sql, { id: USER });
      await insertUser(sql, { id: OTHER });
    });

    afterAll(async () => {
      await sql?.end();
      await db?.drop();
    });

    async function message() {
      const thread = await insertThread(sql, { user_id: USER });
      return insertMessage(sql, { user_id: USER, thread_id: thread });
    }

    async function task() {
      const [row] =
        await sql`INSERT INTO task_items (user_id, content) VALUES (${USER}, 'Task') RETURNING id`;
      return row.id;
    }

    async function document() {
      const [row] =
        await sql`INSERT INTO documents (user_id, blocks) VALUES (${USER}, ${sql.json(blocks)}) RETURNING id`;
      return row.id;
    }

    it('requires confirmation for every legacy ambiguous delivery, including exhausted failures', () => {
      expect(legacyDeliveries).toEqual([
        { label: 'attempted-pending', status: 'uncertain' },
        { label: 'confirmed-sent', status: 'sent' },
        { label: 'exhausted-failed', status: 'uncertain' },
        { label: 'fresh-pending', status: 'pending' },
        { label: 'leased', status: 'uncertain' },
        { label: 'unattempted-failed', status: 'failed' },
      ]);
    });

    it('backfills a shared legacy image without duplicating the registry', () => {
      expect(backfill.images).toEqual([{ pathname: PATH, unreferenced_at: null }]);
      expect(backfill.refs).toEqual([
        { source_kind: 'document', pathname: PATH },
        { source_kind: 'template', pathname: PATH },
      ]);
    });

    it('retains an image until its last document and template reference is gone', async () => {
      const first = await document();
      const second = await document();
      await sql`INSERT INTO document_templates (user_id, title, blocks) VALUES (${USER}, 'Template', ${sql.json(blocks)})`;
      await sql`DELETE FROM documents WHERE id = ${first}`;
      await sql`UPDATE documents SET blocks = '[]'::jsonb WHERE id = ${second}`;
      expect(
        (await sql`SELECT unreferenced_at FROM document_images`)[0].unreferenced_at,
      ).toBeNull();
      await sql`DELETE FROM document_templates`;
      expect(await sql`SELECT pathname FROM document_image_references`).toHaveLength(0);
      expect(
        (await sql`SELECT unreferenced_at FROM document_images`)[0].unreferenced_at,
      ).toBeInstanceOf(Date);
    });

    it('rolls reference changes back with the document write', async () => {
      const id = await document();
      await expect(
        sql.begin(async (tx) => {
          await tx`UPDATE documents SET blocks = '[]'::jsonb WHERE id = ${id}`;
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(await sql`SELECT pathname FROM document_image_references`).toEqual([
        { pathname: PATH },
      ]);
      expect(
        (await sql`SELECT unreferenced_at FROM document_images`)[0].unreferenced_at,
      ).toBeNull();
    });

    it('queues every deleted storage pointer even when its owner cascades away', async () => {
      await sql`INSERT INTO document_files (user_id, name, size_bytes, object_key) VALUES (${USER}, 'file', 1, 'file-key')`;
      await sql`INSERT INTO task_comments (user_id, task_id, object_key, file_name, mime_type, size_bytes) VALUES (${USER}, ${await task()}, 'comment-key', 'a.txt', 'text/plain', 1)`;
      await sql`INSERT INTO attachments (message_id, blob_url) VALUES (${await message()}, 'https://store/mail')`;
      await sql`INSERT INTO outbound_attachments (user_id, blob_url) VALUES (${USER}, 'https://store/upload')`;
      await document();
      await sql`DELETE FROM users WHERE id = ${USER}`;
      const jobs =
        await sql`SELECT storage, object_key FROM object_cleanup_jobs ORDER BY object_key`;
      expect(jobs).toEqual([
        { storage: 'r2', object_key: 'comment-key' },
        { storage: 'r2', object_key: 'file-key' },
        { storage: 'blob', object_key: 'https://store/mail' },
        { storage: 'blob', object_key: 'https://store/upload' },
      ]);
      expect(
        (await sql`SELECT unreferenced_at FROM document_images`)[0].unreferenced_at,
      ).toBeInstanceOf(Date);
    });

    it('queues a dropped attachment and keeps queue writes atomic with metadata', async () => {
      await sql`INSERT INTO task_comments (user_id, task_id, body, object_key, file_name, mime_type, size_bytes) VALUES (${USER}, ${await task()}, 'Note', 'drop-key', 'a.txt', 'text/plain', 1)`;
      await sql`UPDATE task_comments SET object_key = NULL, file_name = NULL, mime_type = NULL, size_bytes = NULL`;
      expect(await sql`SELECT object_key FROM object_cleanup_jobs`).toEqual([
        { object_key: 'drop-key' },
      ]);
      await sql`INSERT INTO document_files (user_id, name, size_bytes, object_key) VALUES (${USER}, 'file', 1, 'rollback-key')`;
      await expect(
        sql.begin(async (tx) => {
          await tx`DELETE FROM document_files`;
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(await sql`SELECT object_key FROM object_cleanup_jobs`).toEqual([
        { object_key: 'drop-key' },
      ]);
    });

    it('refuses delayed object registration and stale image saves after deletion begins', async () => {
      await sql`INSERT INTO object_cleanup_jobs (storage, object_key, delete_started_at)
      VALUES ('blob', 'https://store/expired', now())`;
      await expect(
        sql`INSERT INTO outbound_attachments (user_id, blob_url) VALUES (${USER}, 'https://store/expired')`,
      ).rejects.toThrow('Stored object has expired');
      const id = await document();
      await sql`UPDATE documents SET blocks = '[]'::jsonb WHERE id = ${id}`;
      await sql`UPDATE document_images SET deleting_at = now() WHERE pathname = ${PATH}`;
      await expect(
        sql`UPDATE documents SET blocks = ${sql.json(blocks)} WHERE id = ${id}`,
      ).rejects.toThrow('Document image has expired');
      expect(await sql`SELECT pathname FROM document_image_references`).toHaveLength(0);
    });

    it('ignores foreign owners and noncanonical image URLs', async () => {
      await sql`INSERT INTO documents (user_id, blocks) VALUES (${OTHER}, ${sql.json(blocks)})`;
      const external = [{ data: { file: { url: 'https://example.org/image.png' } } }];
      await sql`INSERT INTO documents (user_id, blocks) VALUES (${USER}, ${sql.json(external)})`;
      expect(await sql`SELECT pathname FROM document_images`).toHaveLength(0);
    });

    it('keeps the cleanup ledger and image registry inaccessible to browser roles', async () => {
      const rows = await sql`SELECT relrowsecurity FROM pg_class
      WHERE oid IN ('object_cleanup_jobs'::regclass, 'document_images'::regclass,
        'document_image_references'::regclass, 'object_cleanup_cursors'::regclass,
        'outbound_deliveries'::regclass, 'outbound_delivery_uploads'::regclass)`;
      expect(rows.every((row) => row.relrowsecurity)).toBe(true);
      const [access] =
        await sql`SELECT has_table_privilege('anon', 'object_cleanup_jobs', 'SELECT') AS anon,
      has_table_privilege('authenticated', 'document_images', 'UPDATE') AS authenticated,
      has_table_privilege('authenticated', 'outbound_deliveries', 'SELECT') AS delivery_access`;
      expect(access).toEqual({ anon: false, authenticated: false, delivery_access: false });
    });
  },
);
