import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../test/database/fixtures.js';
import { createDatabaseBefore, hasTestDatabase } from '../../test/database/index.js';
import {
  createDocument,
  deleteDocument,
  updateDocument,
} from '../../workers/cookie-web-tasks/src/documents/documents.js';
import { restoreRecycleBinItem } from '../../workers/cookie-web-tasks/src/recycleBin.js';
import { runAsInternalCaller } from '../../shared/internal-identity.js';
import {
  captureDocumentVersion,
  getDocumentVersions,
  nameDocumentVersion,
  pruneDocumentVersions,
  renameDocumentVersion,
  restoreDocumentVersion,
} from '../../workers/cookie-web-tasks/src/documents/documentVersions.js';
import { expectContract } from '../../shared/test/contracts.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PATH = `documents/${USER}/version-image-XYZ.png`;
const IMAGE_URL = `https://store.private.blob.vercel-storage.com/${PATH}`;
const imageBlocks = [{ type: 'image', data: { file: { url: IMAGE_URL }, caption: '' } }];
const paragraph = (/** @type {string} */ text) => [{ id: 'b1', type: 'paragraph', data: { text } }];
const deps = {
  env: {},
  hybridSearch: async () => {
    throw new Error('not used');
  },
};

describe.skipIf(!hasTestDatabase())('0139 document versions on PostgreSQL', () => {
  /** @type {any} */
  let db;
  /** @type {any} */
  let sql;
  /** @type {any} */
  let oldRow;

  beforeAll(async () => {
    // A document from before 0139, to check the backfill leaves it alone.
    db = await createDatabaseBefore('document versions', '0139_document_versions.sql');
    sql = postgres(db.url, { max: 2, onnotice: () => {} });
    await insertUser(sql, { id: USER });
    await sql`INSERT INTO documents (id, user_id, title) VALUES
      ('99999999-9999-4999-8999-999999999999', ${USER}, 'Old')`;
    db.migrateRest();
    [oldRow] = await sql`SELECT content_updated_at, content_source FROM documents`;
  }, 180_000);

  beforeEach(async () => {
    await sql`TRUNCATE users, document_images, document_image_references, object_cleanup_jobs CASCADE`;
    await insertUser(sql, { id: USER });
    await insertUser(sql, { id: OTHER });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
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

  /** @param {string} doc */
  const versionsOf = (doc) =>
    sql`SELECT title, source, name, edited_at FROM document_versions
        WHERE document_id = ${doc} ORDER BY edited_at DESC, id DESC`;

  /** @param {string} doc */
  const endSession = (doc) =>
    sql`UPDATE documents SET content_updated_at = now() - interval '11 minutes' WHERE id = ${doc}`;

  it('skips a snapshot identical to the latest version and a blank document', async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('Hello')) });
    const blankDoc = await insertDocument({ title: '' });
    expect(await captureDocumentVersion(sql, USER, doc)).not.toBeNull();
    expect(await captureDocumentVersion(sql, USER, doc)).toBeNull(); // identical
    expect(await captureDocumentVersion(sql, USER, blankDoc)).toBeNull();
    const blankTab = [{ id: 'main', parentId: null, title: 'Tab 1', blocks: [] }];
    const tabbed = await insertDocument({ title: '', tabs: sql.json(blankTab) });
    expect(await captureDocumentVersion(sql, USER, tabbed)).toBeNull();
    // A colour-only change is a different state.
    await sql`UPDATE documents SET color = '#1a73e8' WHERE id = ${doc}`;
    expect(await captureDocumentVersion(sql, USER, doc)).not.toBeNull();
    // Naming forces a row even when identical.
    const named = await captureDocumentVersion(sql, USER, doc, { name: 'Kept', force: true });
    expect(named).toMatchObject({ name: 'Kept', title: 'Notes', document_id: doc });
    expect(await versionsOf(doc)).toHaveLength(3);
  });

  it('uses content_updated_at, or updated_at when NULL, as edited_at, and content_source as source', async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('A')) });
    await sql`UPDATE documents SET content_updated_at = '2026-12-01T10:00:00Z',
      updated_at = '2026-12-10T10:00:00Z', content_source = 'ai' WHERE id = ${doc}`;
    await captureDocumentVersion(sql, USER, doc);
    await sql`UPDATE documents SET content_updated_at = NULL, blocks = ${sql.json(paragraph('B'))},
      updated_at = '2026-12-05T10:00:00Z', content_source = 'connector' WHERE id = ${doc}`;
    await captureDocumentVersion(sql, USER, doc);
    const rows = await versionsOf(doc);
    expect(rows.map((/** @type {any} */ v) => [v.source, v.edited_at.toISOString()])).toEqual([
      ['connector', '2026-12-05T10:00:00.000Z'],
      ['ai', '2026-12-01T10:00:00.000Z'],
    ]);
  });

  it('prune keeps <30 days, the latest per UTC day to 1 year, named ones always, and drops >1 year', async () => {
    const doc = await insertDocument();
    const day = (/** @type {number} */ ago, /** @type {string} */ time) =>
      sql`((now() AT TIME ZONE 'UTC')::date - ${ago}::int + ${time}::time) AT TIME ZONE 'UTC'`;
    /** @param {string} label @param {any} at @param {string | null} [name] */
    const seed = (label, at, name = null) =>
      sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, name, edited_at)
        VALUES (${USER}, ${doc}, ${label}, '🔹', '[]', 'you', ${name}, ${at})`;
    await seed('1d-a', sql`now() - interval '1 day'`);
    await seed('1d-b', sql`now() - interval '1 day 1 minute'`);
    await seed('40d-0900', day(40, '09:00'));
    await seed('40d-2330', day(40, '23:30'));
    await seed('40d-named', day(40, '22:00'), 'Before rewrite');
    await seed('400d', day(400, '12:00'));
    await seed('400d-named', day(400, '13:00'), 'Old but named');
    await pruneDocumentVersions(sql, doc);
    const remaining = await versionsOf(doc);
    expect(remaining.map((/** @type {any} */ v) => v.title)).toEqual([
      '1d-a',
      '1d-b',
      '40d-2330',
      '40d-named',
      '400d-named',
    ]);
  });

  it('buckets older versions by the UTC day whatever the session time zone', async () => {
    const doc = await insertDocument();
    /** @param {string} label @param {string} time */
    const seed = (label, time) =>
      sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
        VALUES (${USER}, ${doc}, ${label}, '🔹', '[]', 'you',
          ((now() AT TIME ZONE 'UTC')::date - 45 + ${time}::time) AT TIME ZONE 'UTC')`;
    // 23:30 and 00:30 on different local days at UTC+12, the same UTC day.
    await seed('1130Z', '11:30');
    await seed('1230Z', '12:30');
    await sql.begin(async (/** @type {any} */ tx) => {
      await tx`SET LOCAL TimeZone = 'Etc/GMT-12'`;
      await pruneDocumentVersions(tx, doc);
    });
    expect((await versionsOf(doc)).map((/** @type {any} */ v) => v.title)).toEqual(['1230Z']);
  });

  it("captures nothing for another user's document", async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('Mine')) });
    expect(await captureDocumentVersion(sql, OTHER, doc)).toBeNull();
    expect(await versionsOf(doc)).toEqual([]);
  });

  it('a save rejected by the updatedAt guard (409) leaves no version row behind', async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('Before')) });
    await endSession(doc);
    const response = await updateDocument(
      sql,
      USER,
      { id: doc, blocks: paragraph('After'), updatedAt: '2000-01-01T00:00:00.000Z' },
      deps,
    );
    expect(response.status).toBe(409);
    expect(await versionsOf(doc)).toEqual([]);
    const [row] = await sql`SELECT blocks FROM documents WHERE id = ${doc}`;
    expect(row.blocks).toEqual(paragraph('Before'));

    // The same save with the right updatedAt snapshots the previous state.
    const [{ updated_at: current }] = await sql`SELECT updated_at FROM documents WHERE id = ${doc}`;
    const ok = await updateDocument(
      sql,
      USER,
      { id: doc, blocks: paragraph('After'), updatedAt: current.toISOString() },
      deps,
    );
    expect(ok.status).toBe(200);
    expect((await versionsOf(doc)).map((/** @type {any} */ v) => v.source)).toEqual(['you']);
  });

  it('captures at a session boundary and before AI or connector writes, not mid-session', async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('One')) });
    const save = (/** @type {any} */ patch) =>
      updateDocument(sql, USER, { id: doc, ...patch }, deps);

    expect((await save({ blocks: paragraph('Two') })).status).toBe(200);
    expect(await versionsOf(doc)).toHaveLength(0); // same session

    await endSession(doc);
    await save({ blocks: paragraph('Three') });
    expect(await versionsOf(doc)).toHaveLength(1); // 'Two', the end of a session

    await save({ blocks: paragraph('AI'), source: 'ai' });
    await save({ blocks: paragraph('Four') });
    const rows = await versionsOf(doc);
    // 'Three' before the AI write, then the AI's result as its own version.
    expect(rows.map((/** @type {any} */ v) => v.source)).toEqual(['ai', 'you', 'you']);
    const [current] = await sql`SELECT content_source, content_updated_at FROM documents
      WHERE id = ${doc}`;
    expect(current.content_source).toBe('you');

    // A tags-only save is not a content write.
    await sql`UPDATE documents SET content_updated_at = '2026-01-01T00:00:00Z' WHERE id = ${doc}`;
    await save({ tags: ['home'] });
    const [after] = await sql`SELECT content_updated_at FROM documents WHERE id = ${doc}`;
    expect(after.content_updated_at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(await versionsOf(doc)).toHaveLength(3);
  });

  /** @param {string} query */
  const versionsUrl = (query) => new URL(`https://tasks.example/documents/versions?${query}`);

  it('names the current state, reusing an identical unnamed latest version, and renames it', async () => {
    const doc = await insertDocument({ blocks: sql.json(paragraph('Draft')) });
    const first = await nameDocumentVersion(sql, USER, { document: doc, name: 'Draft 1' });
    expect(first.status).toBe(201);
    const { version } = expectContract('documents.versions.name', await first.json());
    expect(version).toMatchObject({ document_id: doc, name: 'Draft 1', source: 'you' });
    expect(version).not.toHaveProperty('blocks');

    // An unnamed snapshot of the same state is named in place.
    await sql`UPDATE document_versions SET name = NULL`;
    const again = await nameDocumentVersion(sql, USER, { document: doc, name: 'Draft 1b' });
    expect((await again.json()).version.id).toBe(version.id);
    expect(await versionsOf(doc)).toHaveLength(1);

    // Already named: a second name saves a second row.
    await nameDocumentVersion(sql, USER, { document: doc, name: 'Draft 1c' });
    expect((await versionsOf(doc)).map((/** @type {any} */ v) => v.name).sort()).toEqual([
      'Draft 1b',
      'Draft 1c',
    ]);

    const renamed = await renameDocumentVersion(sql, USER, { id: version.id, name: 'Final' });
    expect(expectContract('documents.versions.rename', await renamed.json()).version.name).toBe(
      'Final',
    );
    const cleared = await renameDocumentVersion(sql, USER, { id: version.id, name: null });
    expect((await cleared.json()).version.name).toBeNull();

    const list = await getDocumentVersions(sql, USER, versionsUrl(`document=${doc}`));
    const { versions } = expectContract('documents.versions.list', await list.json());
    expect(versions).toHaveLength(2);
    expect(versions[0]).not.toHaveProperty('blocks');
    const one = await getDocumentVersions(sql, USER, versionsUrl(`id=${version.id}`));
    expect(expectContract('documents.versions.get', await one.json()).version.blocks).toEqual(
      paragraph('Draft'),
    );
  });

  it("answers 404 on every endpoint for another user's document or version, leaking nothing", async () => {
    const doc = await insertDocument({ title: 'Secret plans', blocks: sql.json(paragraph('x')) });
    const versionId = (await captureDocumentVersion(sql, USER, doc))?.id;
    /** @param {Response} response */
    const expect404 = async (response) => {
      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).not.toContain('Secret');
      return JSON.parse(text);
    };

    expect(
      await expect404(await getDocumentVersions(sql, OTHER, versionsUrl(`document=${doc}`))),
    ).toEqual({ error: 'Document not found' });
    expect(
      await expect404(await getDocumentVersions(sql, OTHER, versionsUrl(`id=${versionId}`))),
    ).toEqual({ error: 'Version not found' });
    expect(
      await expect404(await nameDocumentVersion(sql, OTHER, { document: doc, name: 'Mine' })),
    ).toEqual({ error: 'Document not found' });
    expect(
      await expect404(await renameDocumentVersion(sql, OTHER, { id: versionId, name: 'Mine' })),
    ).toEqual({ error: 'Version not found' });
    expect(
      await expect404(await restoreDocumentVersion(sql, OTHER, { id: versionId }, deps, {})),
    ).toEqual({ error: 'Version not found' });
    const [untouched] = await sql`SELECT title, content_source FROM documents WHERE id = ${doc}`;
    expect(untouched).toEqual({ title: 'Secret plans', content_source: 'you' });

    const rows = await versionsOf(doc);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBeNull();
  });

  it('restore snapshots the current state first, then writes through the normal path', async () => {
    const target = await insertDocument({ title: 'Linked' });
    const linked = [
      { id: 'l1', type: 'paragraph', data: { text: `See <a href="/documents/${target}">it</a>` } },
      ...imageBlocks,
    ];
    const doc = await insertDocument({ title: 'Plan v1' });
    // Version 1: the linked, illustrated state, written the normal way.
    await updateDocument(sql, USER, { id: doc, blocks: linked }, deps);
    await endSession(doc);
    await updateDocument(
      sql,
      USER,
      { id: doc, title: 'Plan v2', blocks: paragraph('Rewrite') },
      deps,
    );
    const [old] = await versionsOf(doc);
    expect(old).toMatchObject({ title: 'Plan v1', source: 'you' });
    const [{ id: oldId }] = await sql`SELECT id FROM document_versions WHERE document_id = ${doc}`;

    // The old version is now the only thing referencing the image.
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([{ source_kind: 'version' }]);
    expect(
      await sql`SELECT target_id FROM document_links WHERE source_document_id = ${doc}`,
    ).toEqual([]);

    // Restore inside the same session: no gap needed for the snapshot.
    const response = await restoreDocumentVersion(sql, USER, { id: oldId }, deps, {});
    expect(response.status).toBe(200);
    const { document } = expectContract('documents.versions.restore', await response.json());
    expect(document).toMatchObject({ id: doc, title: 'Plan v1', blocks: linked });

    const rows = await versionsOf(doc);
    expect(rows.map((/** @type {any} */ v) => [v.title, v.source])).toEqual([
      ['Plan v2', 'you'], // the pre-restore state
      ['Plan v1', 'you'],
    ]);
    const [current] = await sql`SELECT title, blocks, content_text, content_source
      FROM documents WHERE id = ${doc}`;
    expect(current).toMatchObject({ title: 'Plan v1', blocks: linked, content_source: 'restore' });
    expect(current.content_text).toContain('See it');
    expect(
      await sql`SELECT target_id FROM document_links WHERE source_document_id = ${doc}`,
    ).toEqual([{ target_id: target }]);
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}
        ORDER BY source_kind`,
    ).toEqual([{ source_kind: 'document' }, { source_kind: 'version' }]);
    expect(
      (await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`)[0]
        .unreferenced_at,
    ).toBeNull();

    // The next edit by the owner keeps the restored state as its own version.
    await updateDocument(sql, USER, { id: doc, title: 'Plan v3' }, deps);
    expect((await versionsOf(doc))[0]).toMatchObject({ title: 'Plan v1', source: 'restore' });
  });

  it('tracks images for documents and versions even with unnest and || planted in public', async () => {
    // A role that can create in public could shadow pg_catalog's polymorphic
    // unnest(anyarray) and anyarray || anyarray with exact-type matches.
    await sql.unsafe(`
      CREATE FUNCTION public.unnest(text[]) RETURNS SETOF text LANGUAGE sql
        AS $f$ SELECT NULL::text WHERE false $f$;
      CREATE FUNCTION public.decoy_cat(text[], text[]) RETURNS text[] LANGUAGE sql
        AS $f$ SELECT ARRAY[]::text[] $f$;
      CREATE OPERATOR public.|| (LEFTARG = text[], RIGHTARG = text[], FUNCTION = public.decoy_cat);
    `);
    try {
      const doc = await insertDocument({ blocks: sql.json(imageBlocks) });
      await sql`INSERT INTO document_versions (user_id, document_id, title, emoji, blocks, source, edited_at)
        SELECT user_id, id, title, emoji, blocks, content_source, now() FROM documents WHERE id = ${doc}`;
      expect(
        await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}
          ORDER BY source_kind`,
      ).toEqual([{ source_kind: 'document' }, { source_kind: 'version' }]);
      await sql`UPDATE documents SET blocks = '[]'::jsonb WHERE id = ${doc}`;
      await sql`DELETE FROM document_versions WHERE document_id = ${doc}`;
      expect(await sql`SELECT pathname FROM document_image_references`).toEqual([]);
      const [image] =
        await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`;
      expect(image.unreferenced_at).not.toBeNull();
    } finally {
      await sql.unsafe(`
        DROP OPERATOR public.|| (text[], text[]);
        DROP FUNCTION public.decoy_cat(text[], text[]);
        DROP FUNCTION public.unnest(text[]);
      `);
    }
  });

  it('a titled document created and filled at once by the AI or the connector gets no empty first version', async () => {
    /** @param {() => Promise<Response>} create */
    const createThenFill = async (create, patch) => {
      const created = await create();
      expect(created.status).toBe(201);
      const { document } = await created.json();
      const [row] = await sql`SELECT content_updated_at = created_at AS same, content_source
        FROM documents WHERE id = ${document.id}`;
      return { id: document.id, row, filled: await patch(document.id) };
    };
    const ai = await createThenFill(
      () => createDocument(sql, USER, { kind: 'document', title: 'Kitchen plan' }, deps),
      (/** @type {string} */ id) =>
        updateDocument(sql, USER, { id, blocks: paragraph('Cupboards'), source: 'ai' }, deps),
    );
    expect(ai.row).toEqual({ same: true, content_source: 'you' });
    expect(ai.filled.status).toBe(200);
    expect(await versionsOf(ai.id)).toEqual([]);

    const identity = { userId: USER, email: 'a@b.c' };
    const connector = await createThenFill(
      () =>
        runAsInternalCaller(identity, () =>
          createDocument(sql, USER, { kind: 'document', title: 'Meeting notes' }, deps),
        ),
      (/** @type {string} */ id) =>
        runAsInternalCaller(identity, () =>
          updateDocument(sql, USER, { id, blocks: paragraph('Agenda') }, deps),
        ),
    );
    expect(connector.row).toEqual({ same: true, content_source: 'connector' });
    expect(connector.filled.status).toBe(200);
    expect(await versionsOf(connector.id)).toEqual([]);

    // The filled result is kept when the owner edits next.
    await updateDocument(sql, USER, { id: ai.id, blocks: paragraph('Cupboards, sink') }, deps);
    expect((await versionsOf(ai.id)).map((/** @type {any} */ v) => v.source)).toEqual(['ai']);
  });

  it('a titled document that was edited and then emptied still gets a version', async () => {
    const created = await createDocument(sql, USER, { kind: 'document', title: 'Draft' }, deps);
    const { document } = await created.json();
    await updateDocument(sql, USER, { id: document.id, blocks: paragraph('Text') }, deps);
    await updateDocument(sql, USER, { id: document.id, blocks: [] }, deps);
    const filled = await updateDocument(
      sql,
      USER,
      { id: document.id, blocks: paragraph('AI text'), source: 'ai' },
      deps,
    );
    expect(filled.status).toBe(200);
    const [version] = await sql`SELECT title, blocks, source FROM document_versions
      WHERE document_id = ${document.id}`;
    expect(version).toEqual({ title: 'Draft', blocks: [], source: 'you' });
  });

  it('a pre-0139 titled empty document counts as edited once updated_at moved past created_at', async () => {
    const never = await insertDocument({ title: 'Old empty' });
    const edited = await insertDocument({ title: 'Old emptied' });
    await sql`UPDATE documents SET content_updated_at = NULL WHERE id IN (${never}, ${edited})`;
    await sql`UPDATE documents SET updated_at = created_at + interval '1 day' WHERE id = ${edited}`;
    expect(await captureDocumentVersion(sql, USER, never)).toBeNull();
    expect(await captureDocumentVersion(sql, USER, edited)).not.toBeNull();
  });

  // A body equal to the stored row (Cookie-Web once re-sent loaded blocks
  // whose JSON text differed only in key order, which jsonb does not keep)
  // must not restart the editing session, stamp a writer or snapshot.
  describe('saves that change nothing', () => {
    const rich = [
      {
        id: 'b1',
        type: 'paragraph',
        data: { text: 'Hello <b>there</b>', alignment: 'left' },
        tunes: { anchor: { id: 'a1' } },
      },
      { id: 'b2', type: 'header', data: { level: 2, text: 'Plan' } },
    ];
    /** Same blocks, every object's keys in another order. @type {any[]} */
    const reordered = [
      {
        tunes: { anchor: { id: 'a1' } },
        data: { alignment: 'left', text: 'Hello <b>there</b>' },
        type: 'paragraph',
        id: 'b1',
      },
      { data: { text: 'Plan', level: 2 }, type: 'header', id: 'b2' },
    ];

    /** A document written through the normal path, then aged 11 minutes (the session ended). */
    async function agedDocument(/** @type {Record<string, any>} */ fields = {}) {
      const doc = await insertDocument({ title: 'Plan', ...fields });
      expect((await updateDocument(sql, USER, { id: doc, blocks: rich }, deps)).status).toBe(200);
      await sql`UPDATE documents
        SET content_updated_at = now() - interval '11 minutes',
            updated_at = now() - interval '11 minutes'
        WHERE id = ${doc}`;
      return doc;
    }
    /** @param {string} doc */
    const stateOf = async (doc) =>
      (
        await sql`SELECT updated_at, content_updated_at, content_source, content_text, tags
          FROM documents WHERE id = ${doc}`
      )[0];

    it('identical blocks in another key order: 200 with the same updated_at, nothing written', async () => {
      const doc = await agedDocument();
      const before = await stateOf(doc);
      // jsonb really does hand the keys back in its own order.
      const [{ text }] = await sql`SELECT blocks::text AS text FROM documents WHERE id = ${doc}`;
      expect(text).not.toBe(JSON.stringify(reordered));

      const response = await updateDocument(
        sql,
        USER,
        { id: doc, title: 'Plan', blocks: reordered, updatedAt: before.updated_at.toISOString() },
        deps,
      );
      expect(response.status).toBe(200);
      const { document } = expectContract('documents.update', await response.json());
      expect(document.updated_at).toBe(before.updated_at.toISOString());
      expect(await stateOf(doc)).toEqual(before);
      expect(await versionsOf(doc)).toEqual([]);
    });

    it('identical content with changed tags bumps updated_at but not content_updated_at', async () => {
      const doc = await agedDocument();
      const before = await stateOf(doc);
      const response = await updateDocument(
        sql,
        USER,
        { id: doc, title: 'Plan', blocks: reordered, tags: ['home'] },
        deps,
      );
      expect(response.status).toBe(200);
      const after = await stateOf(doc);
      expect(after.tags).toEqual(['home']);
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      expect(after.content_updated_at).toEqual(before.content_updated_at);
      expect(after.content_source).toBe('you');
      expect(after.content_text).toBe(before.content_text);
      expect(await versionsOf(doc)).toEqual([]);
    });

    it('a real change after the session ended still snapshots', async () => {
      const doc = await agedDocument();
      await updateDocument(sql, USER, { id: doc, blocks: paragraph('Rewritten') }, deps);
      expect((await versionsOf(doc)).map((/** @type {any} */ v) => v.title)).toEqual(['Plan']);
    });

    it('a no-op after the session ended does not restart it: the next real change still snapshots', async () => {
      const doc = await agedDocument();
      const before = await stateOf(doc);
      await updateDocument(sql, USER, { id: doc, blocks: reordered }, deps);
      // Neither a snapshot nor a new session start for the no-op itself …
      expect(await versionsOf(doc)).toEqual([]);
      expect((await stateOf(doc)).content_updated_at).toEqual(before.content_updated_at);
      // … so the session is still over when the real change arrives.
      await updateDocument(sql, USER, { id: doc, blocks: paragraph('Rewritten') }, deps);
      const [version] = await sql`SELECT blocks, source FROM document_versions
        WHERE document_id = ${doc}`;
      expect(version).toEqual({ blocks: rich, source: 'you' });
    });

    it('a no-op with a stale updatedAt answers 409 and writes nothing', async () => {
      const doc = await agedDocument();
      const before = await stateOf(doc);
      const response = await updateDocument(
        sql,
        USER,
        { id: doc, blocks: reordered, updatedAt: '2000-01-01T00:00:00.000Z' },
        deps,
      );
      expect(response.status).toBe(409);
      expect(await stateOf(doc)).toEqual(before);
    });

    // Real edits that a too-loose comparison could mistake for no-ops.
    it.each([
      [
        'a formatting-only change with the same content_text',
        { blocks: [{ ...rich[0], data: { ...rich[0].data, text: 'Hello there' } }, rich[1]] },
        true,
      ],
      ['a block reorder', { blocks: [rich[1], rich[0]] }, true],
      [
        'a key-reordered body that changes one value',
        { blocks: [reordered[0], { data: { text: 'Plan', level: 3 }, type: 'header', id: 'b2' }] },
        true,
      ],
      ['a tag reorder', { tags: ['work', 'home'] }, false],
    ])('%s is saved', async (name, patch, isContent) => {
      const doc = await agedDocument({ tags: sql.array(['home', 'work']) });
      const before = await stateOf(doc);
      const response = await updateDocument(sql, USER, { id: doc, ...patch }, deps);
      expect(response.status).toBe(200);
      const after = await stateOf(doc);
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      const [row] = await sql`SELECT blocks FROM documents WHERE id = ${doc}`;
      if (patch.blocks) expect(row.blocks).toEqual(patch.blocks);
      if (patch.tags) expect(after.tags).toEqual(patch.tags);
      // The search text alone cannot tell this edit apart.
      if (name.startsWith('a formatting')) expect(after.content_text).toBe(before.content_text);
      if (isContent) {
        expect(after.content_updated_at.getTime()).toBeGreaterThan(
          before.content_updated_at.getTime(),
        );
        // The session had ended, so the previous state was snapshotted.
        expect(await versionsOf(doc)).toHaveLength(1);
      } else {
        expect(after.content_updated_at).toEqual(before.content_updated_at);
        expect(await versionsOf(doc)).toEqual([]);
      }
    });

    it('an AI, connector or restore no-op keeps content_source and captures nothing', async () => {
      const doc = await agedDocument();
      const before = await stateOf(doc);
      const ai = await updateDocument(
        sql,
        USER,
        { id: doc, blocks: reordered, source: 'ai' },
        deps,
      );
      expect(ai.status).toBe(200);
      const connector = await runAsInternalCaller({ userId: USER, email: 'a@b.c' }, () =>
        updateDocument(sql, USER, { id: doc, title: 'Plan', blocks: reordered }, deps),
      );
      expect(connector.status).toBe(200);

      // Restoring a version identical to the current state.
      await sql`INSERT INTO document_versions
          (user_id, document_id, title, emoji, color, blocks, source, edited_at)
        SELECT user_id, id, title, emoji, color, blocks, 'ai', now() - interval '1 hour'
        FROM documents WHERE id = ${doc}`;
      const [{ id: versionId }] =
        await sql`SELECT id FROM document_versions WHERE document_id = ${doc}`;
      const restored = await restoreDocumentVersion(sql, USER, { id: versionId }, deps, {});
      expect(restored.status).toBe(200);
      expect((await restored.json()).document.blocks).toEqual(rich);

      expect(await stateOf(doc)).toEqual(before);
      expect(await versionsOf(doc)).toHaveLength(1); // only the one seeded above
    });
  });

  it('tracks images in secondary document tabs and preserves them + tabs + backlinks through Recycle Bin restore', async () => {
    const target = await insertDocument({ title: 'Referenced target' });
    const doc = await insertDocument({ title: 'Tabbed doc' });
    const tab1Blocks = paragraph('Tab 1 text');
    const tab2Blocks = [
      { id: 'l2', type: 'paragraph', data: { text: `See <a href="/documents/${target}">it</a>` } },
      ...imageBlocks,
    ];
    const tabs = [
      { id: 'tab-1', parentId: null, title: 'Overview', blocks: tab1Blocks },
      { id: 'tab-2', parentId: null, title: 'Media', blocks: tab2Blocks },
    ];
    const patched = await updateDocument(sql, USER, { id: doc, blocks: tab1Blocks, tabs }, deps);
    expect(patched.status).toBe(200);

    // Image only lives in Tab 2 -> still tracked as referenced by the document.
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([{ source_kind: 'document' }]);
    expect(
      (await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`)[0]
        .unreferenced_at,
    ).toBeNull();

    // Moving the document to Recycle Bin transfers the image reference to recycle_bin.
    const deleted = await deleteDocument(sql, USER, { id: doc }, {});
    expect(deleted.status).toBe(200);
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([{ source_kind: 'recycle_bin' }]);
    expect(
      (await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`)[0]
        .unreferenced_at,
    ).toBeNull();

    // Restoring recovers tabs, backlinks, and document image references cleanly.
    const [{ id: binId }] = await sql`
      SELECT id FROM recycle_bin WHERE user_id = ${USER} AND original_id = ${doc}
    `;
    const restored = await restoreRecycleBinItem(sql, USER, { type: 'document', id: binId }, {});
    expect(restored.status).toBe(200);
    const [restoredDoc] = await sql`SELECT blocks, tabs FROM documents WHERE id = ${doc}`;
    expect(restoredDoc.blocks).toEqual(tab1Blocks);
    expect(restoredDoc.tabs).toEqual(tabs);
    expect(
      await sql`SELECT target_id FROM document_links WHERE source_document_id = ${doc}`,
    ).toEqual([{ target_id: target }]);
    expect(
      await sql`SELECT source_kind FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([{ source_kind: 'document' }]);

    // Permanent deletion from Recycle Bin drops the reference and marks unreferenced_at.
    await deleteDocument(sql, USER, { id: doc }, {});
    await sql`DELETE FROM recycle_bin WHERE user_id = ${USER} AND original_id = ${doc}`;
    expect(
      await sql`SELECT pathname FROM document_image_references WHERE pathname = ${PATH}`,
    ).toEqual([]);
    expect(
      (await sql`SELECT unreferenced_at FROM document_images WHERE pathname = ${PATH}`)[0]
        .unreferenced_at,
    ).not.toBeNull();
  });
});
