import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { insertUser } from '../../test/database/fixtures.js';
import {
  createContactDate,
  deleteContactDate,
  getPersonDetail,
  listPeople,
  updateContactDate,
  updateKeepInTouch,
} from '../../workers/cookie-web-messages/src/people.js';

describe.skipIf(!hasTestDatabase())(
  'people dates and keep-in-touch migration on PostgreSQL',
  () => {
    const userId = crypto.randomUUID();
    /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
    let db;
    /** @type {import('postgres').Sql} */
    let sql;

    beforeAll(async () => {
      db = await createMigratedDatabase('people dates keep in touch');
      sql = postgres(db.url, { max: 2, onnotice: () => undefined });
      await insertUser(sql, { id: userId, email: 'owner@example.com' });
    });

    afterAll(async () => {
      await sql?.end();
      await db?.drop();
    });

    it('persists dates, keep-in-touch reminders, waiting conversations, files, events, and commitments', async () => {
      const personEmail = 'alex@studio.example';
      const threadId = crypto.randomUUID();
      const sentAtOld = '2026-07-01T10:00:00Z';

      // Seed thread + 5 old messages (3 sent, 2 received) so Keep in touch is suggested.
      await sql`
      INSERT INTO threads (id, user_id, subject, last_message_at, message_count)
      VALUES (${threadId}, ${userId}, 'Summer project', ${sentAtOld}::timestamptz, 5)
    `;
      const msgIds = [];
      for (let i = 0; i < 5; i += 1) {
        const id = crypto.randomUUID();
        msgIds.push(id);
        const isSent = i < 3;
        const sentAt = `2026-07-0${i + 1}T10:00:00Z`;
        await sql`
        INSERT INTO messages (
          id, thread_id, user_id, from_name, from_address, recipients, subject, snippet,
          sent_at, is_sent, is_unread, is_archived, screening_status
        ) VALUES (
          ${id}, ${threadId}, ${userId},
          ${isSent ? 'Owner' : 'Alex Morgan'},
          ${isSent ? 'owner@example.com' : personEmail},
          ${isSent ? sql.json({ to: [{ name: 'Alex Morgan', address: personEmail }] }) : sql.json({})}::jsonb,
          'Summer project',
          'Checking in',
          ${sentAt}::timestamptz,
          ${isSent},
          ${!isSent && i === 4},
          false,
          'allowed'
        )
      `;
      }

      // Add an attachment and an open commitment.
      await sql`
      INSERT INTO attachments (message_id, filename, content_type, size_bytes, blob_url, is_inline)
      VALUES (${msgIds[4]}, 'deck.pdf', 'application/pdf', 12345, 'mail-attachments/deck.pdf', false)
    `;
      await sql`
      INSERT INTO commitments (user_id, message_id, quote, due_on, status)
      VALUES (${userId}, ${msgIds[0]}, 'I will send the updated timeline', '2026-12-30', 'open')
    `;

      // Add a Cookie calendar event mentioning Alex Morgan.
      const [cal] = await sql`
      INSERT INTO calendars (user_id, name, color)
      VALUES (${userId}, 'Work', '#2563eb')
      RETURNING id
    `;
      await sql`
      INSERT INTO calendar_events (user_id, title, event_date, start_time, duration_minutes, calendar)
      VALUES (${userId}, 'Coffee with Alex Morgan', '2027-01-05', '11:00', 45, ${cal.id})
    `;

      // Add a birthday date.
      const createdDateResp = await createContactDate(sql, userId, {
        address: personEmail,
        kind: 'birthday',
        month: 1,
        day: 8,
        year: 1990,
        today: '2026-12-28',
      });
      expect(createdDateResp.status).toBe(201);
      const { date: createdDate } = await createdDateResp.json();

      // Directory should suggest Keep in touch and show the upcoming birthday.
      const listResp = await listPeople(
        sql,
        userId,
        new URL('https://example.test/messages/people?today=2026-12-28'),
      );
      expect(listResp.status).toBe(200);
      const listed = await listResp.json();
      expect(listed.suggestions.map((/** @type {any} */ s) => s.address)).toContain(personEmail);
      expect(listed.upcomingDates.map((/** @type {any} */ d) => d.id)).toContain(createdDate.id);

      // Detail should aggregate conversations, files, events, commitments, dates, and suggestion.
      const detailResp = await getPersonDetail(
        sql,
        userId,
        new URL(
          `https://example.test/messages/people/detail?address=${encodeURIComponent(personEmail)}&today=2026-12-28`,
        ),
      );
      expect(detailResp.status).toBe(200);
      const detail = await detailResp.json();
      expect(detail.person.keepInTouch.suggested).toBe(true);
      expect(detail.conversations[0].waitingState).toBe('waiting_on_you');
      expect(detail.files[0].filename).toBe('deck.pdf');
      expect(detail.commitments[0].direction).toBe('from_you');
      expect(detail.events.upcoming[0].title).toBe('Coffee with Alex Morgan');
      expect(detail.dates[0].label).toBe('Birthday');

      // Accepting Keep in touch removes them from suggestions and sets nextAt.
      const kitResp = await updateKeepInTouch(sql, userId, {
        address: personEmail,
        action: 'set',
        days: 60,
        today: '2026-12-28',
      });
      expect(kitResp.status).toBe(200);
      expect((await kitResp.json()).keepInTouch).toMatchObject({ days: 60, nextAt: '2027-02-26' });

      // Update and delete the date.
      const patchDateResp = await updateContactDate(sql, userId, {
        id: createdDate.id,
        kind: 'birthday',
        label: "Alex's Birthday",
        month: 1,
        day: 9,
        year: 1990,
        today: '2026-12-28',
      });
      expect(patchDateResp.status).toBe(200);
      expect((await patchDateResp.json()).date.label).toBe("Alex's Birthday");

      const delDateResp = await deleteContactDate(sql, userId, createdDate.id);
      expect(delDateResp.status).toBe(200);
    });
  },
);
