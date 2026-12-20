import postgres from 'postgres';
import { expect, test } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { createAutomation } from '../src/automations.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRIGGER = { type: 'cron', expression: '0 0 * * 1', timeZone: 'Europe/London' };
const BODY = {
  name: 'Clean slate',
  instruction: 'Move every overdue task to today.',
  trigger: TRIGGER,
};
const NOW = new Date('2026-11-28T15:00:00Z');

// Real Postgres, two connections: the account limit has to hold when two
// saves arrive together, which a mocked sql cannot show.
test.skipIf(!hasTestDatabase())(
  'two saves at once cannot take an account past its limit',
  async () => {
    const db = await createMigratedDatabase('automation limit');
    const admin = postgres(db.url, { max: 1, onnotice: () => {} });
    const connect = () => postgres(db.url, { max: 1 });
    const clients = [connect(), connect(), connect(), connect()];
    try {
      await insertUser(admin, { id: USER_ID });
      await admin.unsafe(`
        INSERT INTO automations (user_id, name, handler, trigger)
        SELECT '${USER_ID}', 'Existing ' || n, 'reschedule_overdue', '{}'::jsonb
        FROM generate_series(1, 19) AS n;
        -- System automations do not count towards the limit.
        INSERT INTO automations (user_id, name, handler, trigger, system)
        VALUES ('${USER_ID}', 'Todoist Sync', 'todoist_sync', '{}'::jsonb, true),
               ('${USER_ID}', 'AI Today Refresh', 'ai_today', '{}'::jsonb, true);
      `);

      // One place left, four saves racing for it.
      const responses = await Promise.all(
        clients.map((sql) => createAutomation(sql, USER_ID, BODY, NOW)),
      );

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409]);
      const [{ count }] = await admin.unsafe(`SELECT count(*)::int AS count FROM automations`);
      expect(count).toBe(22);
    } finally {
      await Promise.all(clients.map((sql) => sql.end({ timeout: 2 })));
      await admin.end({ timeout: 2 });
      await db.drop();
    }
  },
  20_000,
);
