import { describe, expect, test } from 'vitest';
import { syncSystemAutomations } from '../src/systemAutomations.js';
import { createMockSql } from './helpers.js';

// A Saturday afternoon in London.
const NOW = new Date('2026-11-28T15:30:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OWNER = { OWNER_EMAIL: 'Owner@Example.com' };
const EVERY_DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const TODOIST_TRIGGER = {
  type: 'interval',
  intervalHours: 1,
  startHour: 7,
  endHour: 20,
  days: EVERY_DAY,
  timeZone: 'Europe/London',
};
const AI_TRIGGER = {
  type: 'interval',
  intervalHours: 1,
  startHour: 9,
  endHour: 19,
  days: EVERY_DAY,
  timeZone: 'Europe/London',
};

/** @param {Record<string, unknown>} [overrides] */
const connection = (overrides = {}) => ({
  userId: USER,
  enabled: true,
  timeZone: 'Europe/London',
  ...overrides,
});
/** @param {Record<string, unknown>} [overrides] */
const row = (overrides = {}) => ({
  id: 'row-1',
  userId: USER,
  handler: 'todoist_sync',
  trigger: TODOIST_TRIGGER,
  enabled: true,
  nextRunAt: new Date('2026-11-28T16:00:00Z'),
  ...overrides,
});
/** The writes a run made, by their first two words. @param {any} sql */
const writes = (sql) =>
  sql.calls
    .map((call) => call.text.trim().split(/\s+/).slice(0, 2).join(' '))
    .filter((words) => !words.startsWith('SELECT'));

describe('the Todoist sync automation', () => {
  test('is added for a connection that has none: hourly, 07:00 to 20:00, in its own zone', async () => {
    const sql = createMockSql([[connection({ timeZone: 'America/New_York' })], []]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({
      added: 1,
      changed: 0,
      removed: 0,
    });

    const insert = sql.calls[2];
    expect(insert.text).toContain('ON CONFLICT (user_id, handler) WHERE system DO NOTHING');
    expect(insert.values).toEqual([
      USER,
      'Todoist Sync',
      'todoist_sync',
      { ...TODOIST_TRIGGER, timeZone: 'America/New_York' },
      true,
      // 10:30 in New York: the next run is 11:00 there.
      new Date('2026-11-28T16:00:00Z'),
    ]);
  });

  test('is added switched off, with no next run, when the hourly sync is off', async () => {
    const sql = createMockSql([[connection({ enabled: false })], []]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values.slice(4)).toEqual([false, null]);
  });

  test('falls back to Europe/London for an account whose zone cannot be read', async () => {
    const sql = createMockSql([[connection({ timeZone: 'Mars/Olympus' })], []]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values[3]).toEqual(TODOIST_TRIGGER);
  });

  test('is left alone when it already agrees with the connection', async () => {
    const sql = createMockSql([[connection()], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({
      added: 0,
      changed: 0,
      removed: 0,
    });
    expect(writes(sql)).toEqual([]);
  });

  test('is switched off, keeping its schedule, when the hourly sync is switched off', async () => {
    const sql = createMockSql([[connection({ enabled: false })], [row()]]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values).toEqual([TODOIST_TRIGGER, false, null, 'row-1']);
  });

  test('is scheduled from now when the hourly sync is switched back on', async () => {
    const sql = createMockSql([[connection()], [row({ enabled: false, nextRunAt: null })]]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values).toEqual([
      TODOIST_TRIGGER,
      true,
      new Date('2026-11-28T16:00:00Z'),
      'row-1',
    ]);
  });

  test('follows the account to another time zone', async () => {
    const sql = createMockSql([[connection({ timeZone: 'Asia/Tokyo' })], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toMatchObject({ changed: 1 });

    // 00:30 on Sunday in Tokyo: the window opens at 07:00 there.
    expect(sql.calls[2].values).toEqual([
      { ...TODOIST_TRIGGER, timeZone: 'Asia/Tokyo' },
      true,
      new Date('2026-11-28T22:00:00Z'),
      'row-1',
    ]);
  });

  test('is removed, with its runs, once Todoist is disconnected', async () => {
    const sql = createMockSql([[], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({
      added: 0,
      changed: 0,
      removed: 1,
    });
    expect(sql.calls[2].text).toContain('DELETE FROM automations WHERE id = ? AND system');
    expect(sql.calls[2].values).toEqual(['row-1']);
  });

  test('keeps each person’s own: one is added while another is left as it is', async () => {
    const sql = createMockSql([[connection(), connection({ userId: OTHER })], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({
      added: 1,
      changed: 0,
      removed: 0,
    });
    expect(sql.calls[2].values[0]).toBe(OTHER);
  });
});

describe('the AI Today automation', () => {
  const settings = (schedule = {}) => ({
    model: 'gpt-6-luna',
    schedule: {
      enabled: true,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      startHour: 8,
      endHour: 18,
      intervalHours: 2,
      timezone: 'Europe/London',
      ...schedule,
    },
  });

  test('is added for the owner’s mailbox on the schedule saved in Settings', async () => {
    const sql = createMockSql([[], [{ userId: USER, settings: settings() }], []]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toMatchObject({ added: 1 });

    // The owner is found by address, whatever its case.
    expect(sql.calls[1].values[0]).toBe('owner@example.com');
    expect(sql.calls[3].values).toEqual([
      USER,
      'AI Today Refresh',
      'ai_today',
      {
        type: 'interval',
        intervalHours: 2,
        startHour: 8,
        endHour: 18,
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
        timeZone: 'Europe/London',
      },
      true,
      // Saturday afternoon: the next weekday slot is Monday 08:00.
      new Date('2026-11-30T08:00:00Z'),
    ]);
  });

  test('uses the default schedule for an owner who has never saved one', async () => {
    const sql = createMockSql([[], [{ userId: USER, settings: null }], []]);

    await syncSystemAutomations(sql, OWNER, NOW);

    expect(sql.calls[3].values.slice(3)).toEqual([
      AI_TRIGGER,
      true,
      new Date('2026-11-28T16:00:00Z'),
    ]);
  });

  test('takes a new schedule from Settings and moves the next run to it', async () => {
    const existing = row({ handler: 'ai_today', trigger: AI_TRIGGER });
    const sql = createMockSql([
      [],
      [{ userId: USER, settings: settings({ days: EVERY_DAY, intervalHours: 3 }) }],
      [existing],
    ]);

    await syncSystemAutomations(sql, OWNER, NOW);

    // Every 3 hours from 08:00: 08, 11, 14, 17. After 15:30 that is 17:00.
    expect(sql.calls[3].values).toEqual([
      expect.objectContaining({ intervalHours: 3, startHour: 8, endHour: 18 }),
      true,
      new Date('2026-11-28T17:00:00Z'),
      'row-1',
    ]);
  });

  test('is switched off when the schedule is switched off in Settings', async () => {
    const existing = row({ handler: 'ai_today', trigger: AI_TRIGGER });
    const sql = createMockSql([
      [],
      [{ userId: USER, settings: { schedule: { enabled: false } } }],
      [existing],
    ]);

    await syncSystemAutomations(sql, OWNER, NOW);

    expect(sql.calls[3].values.slice(1, 3)).toEqual([false, null]);
  });

  test('keeps running on the default hours when the saved hours do not make a window', async () => {
    const sql = createMockSql([
      [],
      [{ userId: USER, settings: settings({ startHour: 20, endHour: 6 }) }],
      [],
    ]);

    await syncSystemAutomations(sql, OWNER, NOW);

    expect(sql.calls[3].values[3]).toMatchObject({ startHour: 9, endHour: 19 });
  });

  test('exists for nobody when no owner is configured, and an old one is removed', async () => {
    const sql = createMockSql([[], [row({ handler: 'ai_today', trigger: AI_TRIGGER })]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toMatchObject({ removed: 1 });
    // No read of the users table at all.
    expect(sql.calls).toHaveLength(3);
  });
});

describe('for one person', () => {
  test('reads and writes only that person’s settings and automations', async () => {
    const sql = createMockSql([[connection()], [], []]);

    await syncSystemAutomations(sql, OWNER, NOW, USER);

    expect(sql.calls[0].values).toEqual([USER, USER]);
    expect(sql.calls[1].values).toEqual(['owner@example.com', USER, USER]);
    expect(sql.calls[2].values).toEqual([USER, USER]);
  });

  test('gives someone who is not the owner no AI Today automation', async () => {
    // The owner lookup, narrowed to this person, finds no row.
    const sql = createMockSql([[], [], []]);

    await expect(syncSystemAutomations(sql, OWNER, NOW, OTHER)).resolves.toEqual({
      added: 0,
      changed: 0,
      removed: 0,
    });
  });
});
