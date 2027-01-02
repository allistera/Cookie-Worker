import { expectContract } from '../../../shared/test/contracts.js';
import postgres from 'postgres';
import { expect, test, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import {
  browserReminder,
  deliverReminders,
  dueReminders,
  reminderSettings,
} from '../src/reminders.js';
import { syncCalendarSubscription } from '../../cookie-web-calendar/src/calendarSync.js';
import { stubPublicDns } from './helpers.js';

test('uses real minutes across midnight and DST, and checks each recurrence', () => {
  const event = {
    time_zone: 'Europe/London',
    lead_minutes: 10,
    local_time: '00:05',
    source_date: '2026-01-01',
    recurrence_rule: 'WEEKLY;BYDAY=MO;UNTIL=2026-06-01',
  };
  const now = Date.parse('2026-05-31T22:55Z');
  expect(dueReminders([event], now)).toMatchObject([{ occurrence_date: '2026-06-01' }]);
  expect(dueReminders([{ ...event, excluded_dates: ['2026-06-01'] }], now)).toEqual([]);
  for (const minutes of [-1, 5, 1440, 10080]) {
    expect(dueReminders([event], now + minutes * 60000)).toEqual([]);
  }
  const spring = {
    ...event,
    recurrence_rule: null,
    source_date: '2026-03-29',
    local_time: '02:05',
  };
  expect(dueReminders([spring], Date.parse('2026-03-29T00:55Z'))).toHaveLength(1);
  const task = {
    time_zone: 'Asia/Kolkata',
    lead_minutes: 0,
    local_time: '04:25',
    source_date: '2026-06-01',
  };
  expect(dueReminders([task, { ...task, time_zone: 'Invalid' }], now + 240000)).toHaveLength(1);
  expect(dueReminders([task], now - 60000)).toEqual([]);
});

test.skipIf(!hasTestDatabase())(
  'separates browser claims and ntfy, and rechecks live sources',
  async () => {
    const db = await createMigratedDatabase('reminders');
    const sql = postgres(db.url, { max: 2 });
    try {
      const user = await insertUser(sql);
      const other = await insertUser(sql);
      const [calendar] = await sql`INSERT INTO calendars (user_id, name, color)
      VALUES (${user}, 'Meetings', '#123456') RETURNING id`;
      await sql`INSERT INTO calendar_events
      (user_id, title, event_date, start_time, duration_minutes, calendar, all_day, recurrence_rule)
      SELECT ${user}, 'Planning', to_char(now() - interval '2 days', 'YYYY-MM-DD'),
        to_char(now() + interval '10 minutes', 'HH24:MI'), 30, ${calendar.id}, all_day, 'DAILY'
      FROM (VALUES (false), (true)) AS events(all_day)`;
      await sql`INSERT INTO task_items (user_id, content, due_date, due_time, time_zone)
      SELECT ${user}, name, current_date, date_trunc('minute',now())::time, 'UTC'
      FROM (VALUES ('Review'), ('Finish')) AS tasks(name)`;
      await sql`INSERT INTO task_items (user_id,content,due_date) VALUES (${user},'Untimed',current_date)`;
      await sql`INSERT INTO ntfy_subscriptions (user_id,topic,server_url)
      VALUES (${user},'alerts','https://ntfy.example')`;
      stubPublicDns();
      const fetchImpl = vi.fn(async (_url, _init) => new Response(null, { status: 200 }));
      const broadcast = vi.fn(async () => 1);
      const getByName = vi.fn(() => ({ broadcast }));
      const run = () => deliverReminders(sql, { fetchImpl, env: { INBOX_HUB: { getByName } } });
      await run();
      expect(fetchImpl).not.toHaveBeenCalled();
      const settings = { eventMinutes: 10, taskDue: true, timeZone: 'UTC' };
      expect(await (await reminderSettings(sql, user, settings)).json()).toEqual(settings);
      await Promise.all([run(), run()]);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      const rows = await sql`SELECT * FROM active_reminders`;
      expect(rows).toHaveLength(3);
      const event = rows.find((r) => r.kind === 'event');
      const task = rows.find((r) => r.title === 'Review');
      if (!task || !event) throw new Error('Expected both a task and an event reminder');
      expect(fetchImpl).toHaveBeenCalledWith(
        'https://ntfy.example/alerts',
        expect.objectContaining({
          body: 'Review',
          headers: expect.objectContaining({
            'X-Click': `https://mail.infinitywave.online/tasks?task=${task.source_id}`,
          }),
        }),
      );
      expect(fetchImpl).toHaveBeenCalledWith(
        'https://ntfy.example/alerts',
        expect.objectContaining({
          body: 'Planning',
          headers: expect.objectContaining({
            'X-Click': `https://mail.infinitywave.online/calendar?date=${event.occurrence_date}&event=${event.source_id}%3A${event.occurrence_date}`,
          }),
        }),
      );
      expect(getByName).toHaveBeenCalledWith(user);
      expect(broadcast).toHaveBeenCalledWith({ op: 'REMINDER', event_id: task.event_id });
      const claim = (row, owner = user) =>
        browserReminder(sql, owner, { action: 'claim', eventId: row.event_id });
      expect((await claim(task, other)).status).toBe(204);
      const claimed = /** @type {any} */ (await (await claim(task)).json());
      expectContract('reminderEvent', claimed);
      expect(claimed.reminder).toMatchObject({ title: 'Task due', body: 'Review' });
      expect((await claim(task)).status).toBe(204);
      await browserReminder(sql, user, {
        action: 'ack',
        eventId: task.event_id,
        claimToken: claimed.claimToken,
      });
      await sql`UPDATE reminder_events SET claimed_until = null`;
      await sql`UPDATE task_items SET completed_at = now() WHERE content = 'Finish'`;
      // An edit after enqueue must refresh the pending schedule without
      // resending a successful ntfy push for the same occurrence.
      await sql`UPDATE calendar_events SET recurrence_rule = 'DAILY;UNTIL=2099-01-01'
        WHERE id = ${event.source_id}`;
      expect((await claim(event)).status).toBe(204);
      await run();
      expect((await claim(event)).status).toBe(200);
      await sql`UPDATE reminder_events SET claimed_until = null`;
      await sql`UPDATE calendar_events SET excluded_dates = ARRAY[${event.occurrence_date}]::text[] WHERE id = ${event.source_id}`;
      expect((await claim(event)).status).toBe(204);
      await run();
      expect((await claim(event)).status).toBe(204);
      await sql`DELETE FROM calendar_events WHERE id = ${event.source_id}`;
      for (const row of rows) expect((await claim(row)).status).toBe(204);
      await run();
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      // Exercise a subscription refresh inside the delivery window, with
      // a title change and more simultaneous alerts than one mail batch.
      const start =
        new Date(Date.now() + 10 * 60000).toISOString().slice(0, 16).replace(/[-:]/g, '') + '00Z';
      const sync = (title) =>
        syncCalendarSubscription(
          sql,
          calendar.id,
          user,
          'https://example.com/feed.ics',
          async () => ({
            status: 200,
            body: new TextEncoder().encode(
              [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'BEGIN:VEVENT',
                'UID:review@example.com',
                'DTSTART:' + start,
                'DURATION:PT30M',
                'SUMMARY:' + title,
                'END:VEVENT',
                'END:VCALENDAR',
              ].join('\r\n'),
            ),
          }),
        );
      expect(await sync('Standup')).toMatchObject({ ok: true, count: 1 });
      await sql`INSERT INTO task_items (user_id, content, due_date, due_time, time_zone)
        SELECT ${user}, 'Task ' || n, current_date, date_trunc('minute',now())::time, 'UTC'
        FROM generate_series(1, 25) n`;
      await run();
      expect(fetchImpl).toHaveBeenCalledTimes(29);
      const [feed] = await sql`SELECT id FROM calendar_events WHERE title = 'Standup'`;
      expect(await sync('Daily standup')).toMatchObject({ ok: true, count: 1 });
      const [updated] = await sql`SELECT id FROM calendar_events WHERE title = 'Daily standup'`;
      expect(updated.id).toBe(feed.id);
      await run();
      expect(fetchImpl).toHaveBeenCalledTimes(29);
    } finally {
      vi.unstubAllGlobals();
      await sql.end();
      await db.drop();
    }
  },
);
