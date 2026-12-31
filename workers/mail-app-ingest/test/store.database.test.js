import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { sentCopyMessageId } from '../../../shared/sentCopyMessageId.js';
import { attachmentsStored, storeEmail } from '../src/store.js';

const OWNER = crypto.randomUUID();

/** @param {Record<string, unknown>} [overrides] */
const record = (overrides = {}) => ({
  messageId: '<reply@friend.example>',
  references: [],
  fromName: 'Friend',
  fromAddress: 'friend@example.com',
  recipients: { to: [], cc: [], bcc: [] },
  subject: 'Re: Hello',
  snippet: 'Hi',
  bodyText: 'Hi',
  bodyHtml: null,
  sentAt: new Date(),
  headers: [],
  attachments: [],
  rawSize: 100,
  truncated: false,
  envelopeFrom: 'friend@example.com',
  envelopeTo: 'me@example.com',
  ...overrides,
});

describe.skipIf(!hasTestDatabase())('storing mail on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('store email');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: OWNER });
  });

  it('files a reply to mail sent from Cookie in its conversation and clears the follow-up', async () => {
    const thread = await insertThread(sql, { user_id: OWNER });
    const sent = await insertMessage(sql, {
      user_id: OWNER,
      thread_id: thread,
      is_sent: true,
      message_id: sentCopyMessageId('<abc123@mail.example>'),
      sent_at: new Date(Date.now() - 60_000),
      follow_up_at: new Date(Date.now() + 86_400_000),
    });

    await storeEmail(sql, record({ references: ['<abc123@mail.example>'] }), OWNER);

    const [reply] = await sql`SELECT thread_id FROM messages WHERE NOT is_sent`;
    expect(reply.thread_id).toBe(thread);
    const [copy] = await sql`SELECT follow_up_at FROM messages WHERE id = ${sent}`;
    expect(copy.follow_up_at).toBeNull();
  });

  it('knows whether an upload belongs to a stored email', async () => {
    const attachment = {
      filename: 'plan.pdf',
      mime_type: 'application/pdf',
      size: 3,
      blob_url: 'mail-attachments/kept/0',
    };
    await storeEmail(sql, record({ attachments: [attachment] }), OWNER);

    expect(await attachmentsStored(sql, OWNER, ['mail-attachments/kept/0'])).toBe(true);
    expect(await attachmentsStored(sql, OWNER, ['mail-attachments/other/0'])).toBe(false);
  });

  it('waits for a store that lost its connection but is still committing', async () => {
    const other = postgres(db.url, { max: 1, onnotice: () => undefined });
    try {
      const locked = Promise.withResolvers();
      const release = Promise.withResolvers();
      const committing = other.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${OWNER}, 0))`;
        locked.resolve(undefined);
        await release.promise;
        const message = await insertMessage(tx, {
          user_id: OWNER,
          thread_id: await insertThread(tx, { user_id: OWNER }),
        });
        await tx`INSERT INTO attachments (message_id, filename, blob_url)
          VALUES (${message}, 'plan.pdf', 'mail-attachments/late/0')`;
      });
      await locked.promise;
      const answer = attachmentsStored(sql, OWNER, ['mail-attachments/late/0']);
      setTimeout(() => release.resolve(undefined), 100);
      expect(await answer).toBe(true);
      await committing;
    } finally {
      await other.end();
    }
  });
});
