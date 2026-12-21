// The messages Worker's responses, built from real rows, against the API
// contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { seedMailbox } from '../../../test/database/mail.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import { getCalendarInvite, getMessage, getMessageExpiry, patchMessage } from '../src/messages.js';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';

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

  it('GET /messages and /messages/calendar-invite for an invitation with an .ics file', async () => {
    const SENDER = 'me@cookie.example';
    const ics = [
      'BEGIN:VCALENDAR',
      'PRODID:-//Example//Calendar//EN',
      'VERSION:2.0',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:team-sync@calendar.example',
      'DTSTAMP:20261117T090000Z',
      'DTSTART:20991201T100000Z',
      'DTEND:20991201T110000Z',
      'SEQUENCE:0',
      'ORGANIZER;CN=Olive Organiser:mailto:olive@calendar.example',
      `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Me:mailto:${SENDER}`,
      'SUMMARY:Team sync',
      'LOCATION:Room 1',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const id = await insertMessage(sql, {
      user_id: USER,
      thread_id: await insertThread(sql, { user_id: USER }),
      from_address: 'olive@calendar.example',
      subject: 'Invitation: Team sync',
      envelope_to: SENDER,
    });
    await sql`INSERT INTO attachments (message_id, filename, content_type, size_bytes, blob_url)
      VALUES (${id}, 'invite.ics', 'text/calendar', ${ics.length}, 'https://blob.example/invite.ics')`;
    const readBlob = async () => ({ stream: new Response(ics).body });

    const message = await expectContractResponse(
      'messages.get',
      await getMessage(sql, USER, String(id), { readBlob }),
    );
    expect(message.calendar_invite).toMatchObject({ title: 'Team sync', location: 'Room 1' });
    const deferred = await expectContractResponse(
      'messages.get',
      await getMessage(sql, USER, String(id), { deferCalendar: true }),
    );
    expect(deferred).toMatchObject({ calendar_invite: null, calendar_invite_pending: true });

    const invite = await expectContractResponse(
      'messages.calendarInvite',
      await getCalendarInvite(sql, USER, String(id), { readBlob, sender: SENDER }),
    );
    expect(invite.calendar_invite).toMatchObject({ title: 'Team sync' });
    expect(invite.calendar_invitation).toMatchObject({
      status: 'active',
      can_reply: true,
      organizer: { address: 'olive@calendar.example' },
    });
    // A message without an .ics file has neither.
    await expectContractResponse(
      'messages.calendarInvite',
      await getCalendarInvite(sql, USER, mail.bare, { readBlob, sender: SENDER }),
    );
  });

  it('answers a malformed id with the error contract', async () => {
    const response = await getMessage(sql, USER, 'not-an-id');
    expect(response.status).toBe(400);
    await expectContractResponse('error', response);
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
