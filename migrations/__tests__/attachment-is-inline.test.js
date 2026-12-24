import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createDatabaseBefore, hasTestDatabase } from '../../test/database/index.js';
import { getAttachmentLibrary } from '../../workers/cookie-web-messages/src/attachmentLibrary.js';

const USER = crypto.randomUUID();
const CASES = [
  { name: 'src', html: '<img src="cid:logo">', type: 'image/png', inline: true },
  { name: 'spaced src', html: "<IMG SRC = \n 'CID:logo'>", type: 'IMAGE/PNG', inline: true },
  { name: 'css url', html: '<p style="background:url( cid:bg)">', type: 'image/gif', inline: true },
  { name: 'not an image', html: '<img src="cid:logo">', type: 'application/pdf', inline: false },
  { name: 'remote image', html: '<img src="https://x/cid:a">', type: 'image/png', inline: false },
  { name: 'no html', html: null, type: 'image/png', inline: false },
  { name: 'no type', html: '<img src="cid:logo">', type: null, inline: false },
];

describe.skipIf(!hasTestDatabase())('0154/0155 embedded pictures on PostgreSQL', () => {
  let db;
  let sql;

  /** @param {string} prefix @param {boolean} sent */
  async function insertCases(prefix, sent) {
    for (const { name, html, type } of CASES) {
      const message = await insertMessage(sql, {
        user_id: USER,
        thread_id: await insertThread(sql, { user_id: USER }),
        body_html: html,
        is_sent: sent,
      });
      // The columns ingest and sent copies name: neither knows is_inline.
      await sql`INSERT INTO attachments (message_id, filename, content_type, size_bytes, blob_url)
        VALUES (${message}, ${`${prefix} ${name}`}, ${type}, 1, 'https://blob.example/a')`;
    }
  }

  beforeAll(async () => {
    db = await createDatabaseBefore('attachment inline', '0154_attachment_is_inline.sql');
    sql = postgres(db.url, { max: 1, onnotice: () => {} });
    await insertUser(sql, { id: USER });
    await insertCases('old', false);
    db.migrateRest();
    await insertCases('received', false);
    await insertCases('sent', true);
  }, 180_000);
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it.each(['old', 'received', 'sent'])('flags %s attachments', async (prefix) => {
    const rows = await sql`
      SELECT filename, is_inline FROM attachments WHERE starts_with(filename, ${`${prefix} `})
    `;
    expect(Object.fromEntries(rows.map((row) => [row.filename, row.is_inline]))).toEqual(
      Object.fromEntries(CASES.map(({ name, inline }) => [`${prefix} ${name}`, inline])),
    );
  });

  it('keeps embedded pictures out of the library unless they are asked for', async () => {
    const list = async (query) => {
      const url = new URL(`https://worker.example/messages/attachments?direction=sent${query}`);
      const { attachments } = await (await getAttachmentLibrary(sql, USER, url)).json();
      return attachments.map((attachment) => attachment.filename).sort();
    };
    const names = (cases) => cases.map(({ name }) => `sent ${name}`).sort();
    expect(await list('')).toEqual(names(CASES.filter(({ inline }) => !inline)));
    expect(await list('&embedded=1')).toEqual(names(CASES));
  });

  it('stays fast on a body with a long run of spaces after src=', async () => {
    const started = Date.now();
    const [row] = await sql`
      SELECT html_shows_cid_image('<img src=' || repeat(' ', 500000) || 'x') AS inline
    `;
    expect(row.inline).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
