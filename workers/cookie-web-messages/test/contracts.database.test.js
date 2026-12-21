// The messages Worker's responses, built from real rows, against the API
// contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import { getMessage, getMessageExpiry, patchMessage } from '../src/messages.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('messages Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {Awaited<ReturnType<typeof seedMailbox>>} */
  let mail;

  beforeAll(async () => {
    db = await createMigratedDatabase('messages contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
    mail = await seedMailbox(sql, USER);
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('GET /messages?id=: with a thread, attachments and unsubscribe, and bare', async () => {
    const full = await expectContractResponse(
      'messages.get',
      await getMessage(sql, USER, mail.received, { deferCalendar: true }),
    );
    expect(full).toMatchObject({
      unsubscribe: { oneClick: true, url: 'https://example.com/u' },
      calendar_invite_pending: false,
    });
    expect(full.thread).toHaveLength(2);
    expect(full.attachments).toHaveLength(1);
    await expectContractResponse('messages.get', await getMessage(sql, USER, mail.bare));
  });

  it('GET /messages/expiry', async () => {
    const expiring = await expectContractResponse(
      'messages.expiry',
      await getMessageExpiry(sql, USER, mail.promotion),
    );
    expect(expiring).toMatchObject({ expiry_type: 'promotion', expires_at: expect.any(String) });
    await expectContractResponse('messages.expiry', await getMessageExpiry(sql, USER, mail.bare));
  });

  it('PATCH /messages: one message, with and without a spam verdict, and by ids', async () => {
    for (const body of [
      { id: mail.received, is_unread: false, scheduled_for: null },
      { id: mail.bare, is_spam: true },
      { id: mail.bare, is_kept: true, scheduled_for: '2999-01-01T09:00:00.000Z' },
      { ids: [mail.received, mail.reply], is_starred: true },
    ]) {
      const response = await patchMessage(
        sql,
        USER,
        expectContract('messages.patch.request', body),
      );
      expect(response.status).toBe(200);
      await expectContractResponse('messages.patch', response);
    }
  });
});
