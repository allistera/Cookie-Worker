// The emails Worker's responses, built from real rows, against the API
// contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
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
