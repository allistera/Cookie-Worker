/// <reference types="vite/client" />
import postgres from 'postgres';
import { expect, test } from 'vitest';
import { createAutomation } from '../src/automations.js';

const databaseUrl = import.meta.env.SCREENING_RETENTION_TEST_DATABASE_URL;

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
test.skipIf(!databaseUrl)(
  'two saves at once cannot take an account past its limit',
  async () => {
    const schema = `automation_limit_${Date.now()}`;
    const admin = postgres(/** @type {string} */ (databaseUrl), {
      infer: true,
      max: 1,
      onnotice: () => {},
    });
    const connect = () =>
      postgres(/** @type {string} */ (databaseUrl), {
        infer: true,
        max: 1,
        connection: { search_path: schema },
      });
    const clients = [connect(), connect(), connect(), connect()];
    try {
      await admin.unsafe(`
        CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.automations (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id uuid NOT NULL,
          name text NOT NULL,
          handler text NOT NULL,
          instruction text NOT NULL DEFAULT '' CHECK (length(instruction) <= 2000),
          trigger jsonb NOT NULL,
          enabled boolean NOT NULL DEFAULT true,
          next_run_at timestamptz,
          system boolean NOT NULL DEFAULT false,
          mcp_servers jsonb NOT NULL DEFAULT '[]'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO ${schema}.automations (user_id, name, handler, trigger)
        SELECT '${USER_ID}', 'Existing ' || n, 'reschedule_overdue', '{}'::jsonb
        FROM generate_series(1, 19) AS n;
        -- System automations do not count towards the limit.
        INSERT INTO ${schema}.automations (user_id, name, handler, trigger, system)
        VALUES ('${USER_ID}', 'Todoist Sync', 'todoist_sync', '{}'::jsonb, true),
               ('${USER_ID}', 'AI Today Refresh', 'ai_today', '{}'::jsonb, true);
      `);

      // One place left, four saves racing for it.
      const responses = await Promise.all(
        clients.map((sql) => createAutomation(sql, USER_ID, BODY, NOW)),
      );

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409]);
      const [{ count }] = await admin.unsafe(
        `SELECT count(*)::int AS count FROM ${schema}.automations`,
      );
      expect(count).toBe(22);
    } finally {
      await Promise.all(clients.map((sql) => sql.end({ timeout: 2 })));
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end({ timeout: 2 });
    }
  },
  20_000,
);
