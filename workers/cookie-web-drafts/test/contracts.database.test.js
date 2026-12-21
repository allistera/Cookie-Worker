// The drafts Worker's responses, built from real rows, against the API
// contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import { createDraft, getDraft, listDrafts, setDraftStar, updateDraft } from '../src/drafts.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('drafts Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('drafts contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('create, read, list, update, conflict and star', async () => {
    const mail = await seedMailbox(sql, USER);
    const [attachment] = await sql`SELECT id FROM attachments LIMIT 1`;
    const body = expectContract('drafts.save.request', {
      to: 'ada@example.com',
      cc: 'grace@example.com',
      subject: 'Re: Train tickets',
      text: 'Thanks!',
      html: '<p>Thanks!</p>',
      replyToMessageId: mail.received,
      followUpAt: '2999-01-01T09:00:00.000Z',
      attachmentIds: [attachment.id],
    });
    const created = await createDraft(sql, USER, body);
    expect(created.status).toBe(201);
    const { draft } = await expectContractResponse('drafts.create', created);

    const full = await expectContractResponse('drafts.get', await getDraft(sql, USER, draft.id));
    expect(full.draft.attachments).toEqual([expect.objectContaining({ source: 'inbound' })]);
    await createDraft(sql, USER, { subject: 'Just a subject' });
    const list = await expectContractResponse('drafts.list', await listDrafts(sql, USER));
    expect(list.drafts).toHaveLength(2);

    const update = expectContract('drafts.save.request', {
      ...body,
      text: 'Thanks again!',
      expectedUpdatedAt: draft.updatedAt,
    });
    const updated = await updateDraft(sql, USER, draft.id, update);
    expect(updated.status).toBe(200);
    await expectContractResponse('drafts.update', updated);

    const stale = await updateDraft(sql, USER, draft.id, update);
    expect(stale.status).toBe(409);
    await expectContractResponse('drafts.update.conflict', stale);

    const star = expectContract('drafts.star.request', { starred: true });
    await expectContractResponse('drafts.star', await setDraftStar(sql, USER, draft.id, star));
  });
});
