import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { MESSAGES_INDEX } from '../meili/messages.js';
import { messagesDriftPage, messagesPage } from '../searchQueries.js';

// The columns larger:/smaller: and filename: are indexed from, read the way
// the reindex and drift sweep read them, on the migrated schema.
describe.skipIf(!hasTestDatabase())('message index size and filename columns', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('message index fields');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('reads raw size, attachment bytes and names for each message', async () => {
    const user = await insertUser(sql);
    const thread = await insertThread(sql, { user_id: user });
    const sized = await insertMessage(sql, { user_id: user, thread_id: thread, raw_size: 4096 });
    const withFiles = await insertMessage(sql, { user_id: user, thread_id: thread });
    const plain = await insertMessage(sql, { user_id: user, thread_id: thread });
    await sql`INSERT INTO attachments (message_id, filename, size_bytes, blob_url)
      VALUES (${withFiles}, 'Q3 Report.PDF', 3000, 'https://blob/1'),
             (${withFiles}, NULL, 500, 'https://blob/2')`;

    for (const rows of [
      await messagesPage(sql, { afterId: null, limit: 10 }),
      await messagesDriftPage(sql, { limit: 10 }),
    ]) {
      const byId = new Map(rows.map((row) => [row.id, MESSAGES_INDEX.toDocument(row)]));
      expect(byId.get(sized)).toMatchObject({ size_bytes: 4096, attachment_terms: [] });
      expect(byId.get(withFiles)).toMatchObject({
        size_bytes: 3500,
        has_attachments: true,
        attachment_terms: ['q3 report.pdf', 'pdf', 'q3', 'report'],
      });
      expect(byId.get(plain)).toMatchObject({ size_bytes: 0, attachment_terms: [] });
    }
  });
});
