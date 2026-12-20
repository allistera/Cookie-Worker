import { readFile } from 'node:fs/promises';
import process from 'node:process';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const databaseUrl = process.env.DOCUMENT_VERSIONS_TEST_DATABASE_URL;
if (process.env.CI && !databaseUrl)
  throw new Error('CI must provide the document versions test database');
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_document_versions_test'
  ) {
    throw new Error(
      'Document versions tests require the isolated localhost cookie_document_versions_test database',
    );
  }
}

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PATH = `documents/${USER}/version-image-XYZ.png`;
const IMAGE_URL = `https://store.private.blob.vercel-storage.com/${PATH}`;
const imageBlocks = [{ type: 'image', data: { file: { url: IMAGE_URL }, caption: '' } }];

/** @param {string} name */
async function migration(name) {
  const text = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  return text.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '');
}

describe.skipIf(!databaseUrl)('0139 document versions on PostgreSQL', () => {
  /** @type {any} */
  let sql;
  /** @type {any} */
  let oldRow;

  beforeAll(async () => {
    sql = postgres(databaseUrl, { max: 2, onnotice: () => {} });
    // A disposable database: start from an empty schema on every run.
    await sql.unsafe(`
      DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
      END $$;
      CREATE TABLE users (id uuid PRIMARY KEY, email text);
      CREATE TABLE document_folders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, parent_id uuid,
        title text NOT NULL, emoji text NOT NULL DEFAULT '📁', created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder_id uuid REFERENCES document_folders(id) ON DELETE SET NULL,
        title text NOT NULL DEFAULT '', emoji text NOT NULL DEFAULT '🔹', color text,
        starred boolean NOT NULL DEFAULT false, tags text[] NOT NULL DEFAULT '{}',
        properties jsonb NOT NULL DEFAULT '[]', blocks jsonb NOT NULL DEFAULT '[]',
        content_text text, search_indexed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE document_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, blocks jsonb NOT NULL DEFAULT '[]');
      CREATE TABLE document_files (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, object_key text NOT NULL UNIQUE);
      CREATE TABLE task_comments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, object_key text UNIQUE);
      CREATE TABLE attachments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, blob_url text NOT NULL);
      CREATE TABLE outbound_attachments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, blob_url text NOT NULL);
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE scheduled_sends (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label text NOT NULL, status text NOT NULL, attempts integer NOT NULL DEFAULT 0,
        claimed_at timestamptz, last_error text,
        CONSTRAINT scheduled_sends_status_check CHECK (status IN ('pending', 'sending', 'sent', 'failed')));
    `);
    await sql`INSERT INTO users (id) VALUES (${USER})`;
    // A document from before 0139, to check the backfill leaves it alone.
    await sql`INSERT INTO documents (id, user_id, title) VALUES
      ('99999999-9999-4999-8999-999999999999', ${USER}, 'Old')`;
    for (const name of [
      '0103_durable_object_cleanup.sql',
      '0137_document_links.sql',
      '0139_document_versions.sql',
    ]) {
      const body = await migration(name);
      await sql.begin((/** @type {any} */ tx) => tx.unsafe(body));
    }
    [oldRow] = await sql`SELECT content_updated_at, content_source FROM documents`;
  });

  beforeEach(async () => {
    await sql`TRUNCATE users, document_images, document_image_references, object_cleanup_jobs CASCADE`;
    await sql`INSERT INTO users (id) VALUES (${USER}), (${OTHER})`;
  });

  afterAll(async () => {
    await sql?.end();
  });

  /** @param {Record<string, any>} [fields] */
  async function insertDocument(fields = {}) {
    const [row] = await sql`
      INSERT INTO documents ${sql({ user_id: USER, title: 'Notes', ...fields })}
      RETURNING id`;
    return row.id;
  }

  it('existing documents keep a NULL content_updated_at and source you; new rows get now()', async () => {
    expect(oldRow.content_updated_at).toBeNull();
    expect(oldRow.content_source).toBe('you');
    const fresh = await insertDocument();
    const [row] =
      await sql`SELECT content_updated_at, content_source FROM documents WHERE id = ${fresh}`;
    expect(row.content_updated_at).not.toBeNull();
    expect(row.content_source).toBe('you');
  });

  it('rejects an unknown source and a 101-character name', async () => {
    const doc = await insertDocument();
    await expect(
      sql`UPDATE documents SET content_source = 'bot' WHERE id = ${doc}`,
    ).rejects.toThrow(/check/);
    await expect(
      sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
        VALUES (${USER}, ${doc}, 't', 'e', '[]', 'bot', now())`,
    ).rejects.toThrow(/check/);
    await expect(
      sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, name, edited_at)
        VALUES (${USER}, ${doc}, 't', 'e', '[]', 'you', ${'x'.repeat(101)}, now())`,
    ).rejects.toThrow(/check/);
    await expect(
      sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, name, edited_at)
        VALUES (${USER}, ${doc}, 't', 'e', '[]', 'you', '', now())`,
    ).rejects.toThrow(/check/);
  });

  it('an image only an old version references stays referenced after the document drops it', async () => {
    const doc = await insertDocument({ blocks: sql.json(imageBlocks) });
    await sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
      SELECT user_id, id, title, emoji, blocks, content_source, now() FROM documents WHERE id = ${doc}`;
    await sql`UPDATE documents SET blocks = '[]'::jsonb WHERE id = ${doc}`;
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([{ source_kind: 'version' }]);
    expect(
      (await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`)[0]
        .unreferenced_at,
    ).toBeNull();
  });

  it('deleting the document cascades its versions and unreferences their images', async () => {
    const doc = await insertDocument({ blocks: sql.json(imageBlocks) });
    await sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
      SELECT user_id, id, title, emoji, blocks, content_source, now() FROM documents WHERE id = ${doc}`;
    await sql`DELETE FROM documents WHERE id = ${doc}`;
    expect(await sql`SELECT count(*)::int AS n FROM document_versions`).toEqual([{ n: 0 }]);
    expect(await sql`SELECT pathname FROM document_image_references`).toEqual([]);
    const images = await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`;
    expect(images[0].unreferenced_at).not.toBeNull();
  });

  it('keeps document_versions away from the anon and authenticated roles', async () => {
    const [grants] = await sql`
      SELECT has_table_privilege('anon', 'document_versions', 'SELECT') AS anon,
             has_table_privilege('authenticated', 'document_versions', 'SELECT') AS authed,
             relrowsecurity AS rls
      FROM pg_class WHERE relname = 'document_versions'`;
    expect(grants).toEqual({ anon: false, authed: false, rls: true });
  });
});
