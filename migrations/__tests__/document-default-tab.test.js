import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../test/database/fixtures.js';
import { createDatabaseBefore, hasTestDatabase } from '../../test/database/index.js';
import { captureDocumentVersion } from '../../workers/cookie-web-tasks/src/documents/documentVersions.js';

const USER = '11111111-1111-4111-8111-111111111111';
const PATH = `documents/${USER}/picture-XYZ.png`;
const IMAGE = {
  type: 'image',
  data: { file: { url: `https://store.private.blob.vercel-storage.com/${PATH}` } },
};
const blocks = [{ id: 'b1', type: 'paragraph', data: { text: 'Body' } }, IMAGE];
const mainTab = (/** @type {any[]} */ body) => [
  { id: 'main', parentId: null, title: 'Tab 1', blocks: body },
];

describe.skipIf(!hasTestDatabase())('0172 a tab for every document', () => {
  /** @type {any} */
  let db;
  /** @type {any} */
  let sql;

  const setUp = async () => {
    db = await createDatabaseBefore('document default tab', '0172_document_default_tab.sql');
    sql = postgres(db.url, { max: 2, onnotice: () => {} });
    await insertUser(sql, { id: USER });
  };
  /** @param {Record<string, any>} fields */
  const insertDocument = async (fields) => {
    const [{ id }] = await sql`
      INSERT INTO documents ${sql({
        user_id: USER,
        updated_at: '2026-12-01T10:00:00.123456Z',
        content_updated_at: '2026-12-01T10:00:00.123456Z',
        ...fields,
      })} RETURNING id`;
    return id;
  };

  afterEach(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('wraps documents and versions without tabs, and changes nothing else', async () => {
    await setUp();
    const filled = await insertDocument({
      title: 'Filled',
      blocks: sql.json(blocks),
      content_text: 'Filled\nBody',
    });
    const empty = await insertDocument({ title: 'Empty' });
    const ownTabs = [
      { id: 'a', parentId: null, title: 'A', blocks },
      { id: 'b', parentId: null, title: 'B', blocks: [] },
    ];
    const tabbed = await insertDocument({
      title: 'Tabbed',
      blocks: sql.json(blocks),
      tabs: sql.json(ownTabs),
    });
    await captureDocumentVersion(sql, USER, filled);
    const rest = () => sql`
      SELECT to_jsonb(d) - 'tabs' AS row FROM documents d
      UNION ALL SELECT to_jsonb(v) - 'tabs' FROM document_versions v
      UNION ALL SELECT to_jsonb(r) FROM document_image_references r
      ORDER BY row`;
    const before = await rest();

    db.migrateRest();

    const tabs = Object.fromEntries(
      (await sql`SELECT id, tabs FROM documents`).map((/** @type {any} */ row) => [
        row.id,
        row.tabs,
      ]),
    );
    expect(tabs).toEqual({
      [filled]: mainTab(blocks),
      [empty]: mainTab([]),
      [tabbed]: ownTabs,
    });
    expect(await sql`SELECT tabs FROM document_versions`).toEqual([{ tabs: mainTab(blocks) }]);
    expect(await rest()).toEqual(before);
    // The saved version still counts as the document's current state.
    expect(await captureDocumentVersion(sql, USER, filled)).toBeNull();
  }, 180_000);

  it('changes nothing when a document and its only tab disagree', async () => {
    await setUp();
    await insertDocument({ title: 'Plain', blocks: sql.json(blocks) });
    await insertDocument({
      title: 'Split',
      blocks: sql.json(blocks),
      tabs: sql.json(mainTab([])),
    });

    expect(() => db.migrateRest()).toThrow();

    expect(await sql`SELECT tabs FROM documents WHERE title = 'Plain'`).toEqual([{ tabs: [] }]);
  }, 180_000);
});
