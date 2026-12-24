// The image inventory against PostgreSQL: its batched insert binds arrays,
// whose types only a real server checks.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { inventoryDocumentImages } from '../../src/files/objectCleanup.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('document image inventory on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('image inventory');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('registers every image on the page with its upload time and advances the cursor', async () => {
    const images = [
      { pathname: `documents/${USER}/one-abc.png`, uploadedAt: new Date('2026-01-01T00:00:00Z') },
      { pathname: `documents/${USER}/two-abc.png`, uploadedAt: new Date('2026-02-01T00:00:00Z') },
    ];
    const bucket = /** @type {any} */ ({
      list: async () => ({
        objects: images.map(({ pathname, uploadedAt }) => ({
          key: pathname,
          uploaded: uploadedAt,
        })),
        truncated: true,
        cursor: 'next-page',
      }),
    });
    await inventoryDocumentImages(sql, bucket);
    // A second pass over the same page leaves the registry as it was.
    await inventoryDocumentImages(sql, bucket);

    const rows = await sql`
      SELECT pathname, user_id, created_at FROM document_images ORDER BY pathname
    `;
    expect([...rows]).toEqual(
      images.map(({ pathname, uploadedAt }) => ({
        pathname,
        user_id: USER,
        created_at: uploadedAt,
      })),
    );
    expect([...(await sql`SELECT name, cursor FROM object_cleanup_cursors`)]).toEqual([
      { name: 'document-images', cursor: 'next-page' },
    ]);
  });
});
