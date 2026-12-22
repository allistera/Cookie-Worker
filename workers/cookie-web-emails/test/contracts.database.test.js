// The emails Worker's responses, built from real rows, against the API
// contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import { getJournalEmails } from '../src/journal.js';
import { handleList, handleState } from '../src/emails.js';
import { getEmailExpiry, putEmailExpiry } from '../src/emailExpiry.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('emails Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {Awaited<ReturnType<typeof seedMailbox>>} */
  let mail;

  beforeAll(async () => {
    db = await createMigratedDatabase('emails contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
    mail = await seedMailbox(sql, USER);
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  /** @param {string} query */
  const list = (query) => handleList(sql, USER, new URL(`https://emails.example/emails${query}`));

  it('GET /emails: the inbox with counts, a cursor page and other folders', async () => {
    const inbox = await expectContractResponse('emails.list', await list('?limit=1'));
    expect(inbox.emails[0]).toMatchObject({
      id: mail.received,
      priority: 'high',
      ai_preview: 'Tickets for Friday',
      has_attachments: true,
      labels: [expect.objectContaining({ name: 'Travel' })],
      category: expect.objectContaining({ name: 'Receipts' }),
    });
    expect(inbox.unreadCount).toBe(2);
    const all = await expectContractResponse('emails.list', await list(''));
    const promotion = all.emails.find((/** @type {any} */ row) => row.id === mail.promotion);
    expect(promotion.expires_at).toEqual(expect.any(String));

    for (const query of ['?folder=sent', '?folder=done', '?folder=processing', '?folder=starred']) {
      await expectContractResponse('emails.list', await list(query));
    }
    const processing = await expectContractResponse(
      'emails.list',
      await list('?folder=processing'),
    );
    expect(processing.emails.map((/** @type {any} */ row) => row.id)).toContain(mail.bare);
    await expectContractResponse(
      'emails.list',
      await list(`?before=${encodeURIComponent('2999-01-01T00:00:00.000Z|' + mail.received)}`),
    );
  });

  it('GET /emails/journal returns only visible highlights within a short local day', async () => {
    const user = await insertUser(sql);
    const [category] =
      await sql`INSERT INTO email_categories (user_id, name, color) VALUES (${user}, 'Important', '#1a73e8') RETURNING id`;
    const from = '2026-03-08T05:00:00.000Z';
    const to = '2026-03-09T04:00:00.000Z';
    /** @param {Record<string, any>} fields */
    async function add(fields, priority = 'normal', spam = 'inbox', owner = user) {
      const id = await insertMessage(sql, {
        user_id: owner,
        thread_id: await insertThread(sql, { user_id: owner }),
        sent_at: new Date(from),
        body_text: 'private',
        is_starred: true,
        ...fields,
      });
      await sql`INSERT INTO message_ai (message_id,status,priority,spam_verdict)
        VALUES (${id},'completed',${priority},${spam})`;
      return id;
    }
    const star = await add({ is_archived: true });
    const important = await add({
      is_starred: false,
      category_id: category.id,
      sent_at: new Date(Date.parse(from) + 1),
    });
    const high = await add({ is_starred: false, sent_at: new Date(Date.parse(to) - 1) }, 'high');
    await add({ sent_at: new Date(to) });
    await add({ sent_at: new Date(Date.parse(from) - 1) });
    await add({ is_starred: false });
    await add({ is_sent: true });
    await add({ is_deleted: true });
    await add({ screening_status: 'held' });
    await add({ screening_status: 'blocked' });
    await add({ scheduled_for: new Date(Date.now() + 86_400_000) });
    await add({}, 'high', 'spam');
    await add({}, 'high', 'inbox', USER);
    const response = await getJournalEmails(
      sql,
      user,
      new URL(`https://emails.example/emails/journal?from=${from}&to=${to}`),
    );
    const { emails, truncated } = await expectContractResponse('emails.journal', response);
    expect(truncated).toBe(false);
    expect(emails.map((/** @type {any} */ row) => row.id)).toEqual([high, important, star]);
    expect(Object.keys(emails[0]).sort()).toEqual([
      'from_address',
      'from_name',
      'id',
      'sent_at',
      'subject',
    ]);
  });

  it('GET /emails/state', async () => {
    await expectContractResponse('emails.state', await handleState(sql, USER));
  });

  it('GET and PUT /emails/expiry', async () => {
    await expectContractResponse('emails.expiry', await getEmailExpiry(sql, USER));
    const body = expectContract('emails.expiry.update.request', {
      expiry: { code: { enabled: true, days: 2 } },
    });
    const response = await putEmailExpiry(sql, USER, body);
    expect(response.status).toBe(200);
    await expectContractResponse('emails.expiry.update', response);
  });
});
