import { describe, expect, test } from 'vitest';
import { syncSystemAutomations } from '../src/systemAutomations.js';
import { createMockSql } from './helpers.js';

// A Saturday afternoon in London.
const NOW = new Date('2026-11-28T15:30:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OWNER = { OWNER_EMAIL: 'Owner@Example.com' };

const TODOIST_TRIGGER = { type: 'cron', expression: '0 7-20 * * *', timeZone: 'Europe/London' };
const AI_TRIGGER = { type: 'cron', expression: '0 9-19 * * *', timeZone: 'Europe/London' };

/** @param {Record<string, unknown>} [overrides] */
const connection = (overrides = {}) => ({
  userId: USER,
  enabled: true,
  timeZone: 'Europe/London',
  ...overrides,
});
/** An existing system automation, as the upkeep reads it. @param {Record<string, unknown>} [overrides] */
const row = (overrides = {}) => ({
  id: 'row-1',
  userId: USER,
  handler: 'todoist_sync',
  ...overrides,
});
/** The writes a run made, by their first two words. @param {any} sql */
const writes = (sql) =>
  sql.calls
    .map((/** @type {{text: string}} */ call) =>
      call.text.trim().split(/\s+/).slice(0, 2).join(' '),
    )
    .filter((/** @type {string} */ words) => !words.startsWith('SELECT'));

describe('the Todoist sync automation', () => {
  test('is added for a connection that has none: hourly, 07:00 to 20:00, in its own zone', async () => {
    const sql = createMockSql([[connection({ timeZone: 'America/New_York' })], []]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({ added: 1, removed: 0 });

    const insert = sql.calls[2];
    expect(insert.text).toContain('ON CONFLICT (user_id, handler) WHERE system DO NOTHING');
    expect(insert.values).toEqual([
      USER,
      'Todoist Sync',
      'todoist_sync',
      'Sync my Todoist account with Cookie.',
      { ...TODOIST_TRIGGER, timeZone: 'America/New_York' },
      true,
      // 10:30 in New York: the next run is 11:00 there.
      new Date('2026-11-28T16:00:00Z'),
    ]);
  });

  test('is added switched off, with no next run, when the connection’s sync is off', async () => {
    const sql = createMockSql([[connection({ enabled: false })], []]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values.slice(4)).toEqual([TODOIST_TRIGGER, false, null]);
  });

  test.each([
    ['cannot be read', 'Mars/Olympus'],
    ['is missing', null],
  ])('falls back to Europe/London for an account whose zone %s', async (_label, timeZone) => {
    const sql = createMockSql([[connection({ timeZone })], []]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[2].values[4]).toEqual(TODOIST_TRIGGER);
  });

  test('is left exactly as the person has it once it exists, whatever the connection says', async () => {
    // Switched off on the connection and in another zone: neither is written
    // over an automation the person may have changed since.
    const sql = createMockSql([[connection({ enabled: false, timeZone: 'Asia/Tokyo' })], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({ added: 0, removed: 0 });
    expect(writes(sql)).toEqual([]);
  });

  test('is removed, with its runs, once Todoist is disconnected', async () => {
    const sql = createMockSql([[], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({ added: 0, removed: 1 });
    expect(sql.calls[2].text).toContain('DELETE FROM automations WHERE id = ANY(?) AND system');
    expect(sql.calls[2].values).toEqual([['row-1']]);
  });

  test('keeps each person’s own: one is added while another is left as it is', async () => {
    const sql = createMockSql([[connection(), connection({ userId: OTHER })], [row()]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({ added: 1, removed: 0 });
    expect(writes(sql)).toEqual(['INSERT INTO']);
    expect(sql.calls[2].values[0]).toBe(OTHER);
  });
});

describe('the AI Today automation', () => {
  test('is added for the owner’s mailbox: hourly, 09:00 to 19:00 UK time', async () => {
    const existing = [row({ handler: 'news_picks' })];
    const sql = createMockSql([[], [{ userId: USER }], existing]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toEqual({
      added: 1,
      removed: 0,
    });

    // The owner is found by address, whatever its case.
    expect(sql.calls[1].values[0]).toBe('owner@example.com');
    expect(sql.calls[3].values).toEqual([
      USER,
      'AI Today Refresh',
      'ai_today',
      'Rebuild AI Today.',
      AI_TRIGGER,
      true,
      new Date('2026-11-28T16:00:00Z'),
    ]);
  });

  test('is left exactly as the person has it once it exists', async () => {
    const existing = [row({ handler: 'ai_today' }), row({ id: 'row-2', handler: 'news_picks' })];
    const sql = createMockSql([[], [{ userId: USER }], existing]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toEqual({
      added: 0,
      removed: 0,
    });
    expect(writes(sql)).toEqual([]);
  });

  test('exists for nobody when no owner is configured, and an old one is removed', async () => {
    const sql = createMockSql([[], [row({ handler: 'ai_today' })]]);

    await expect(syncSystemAutomations(sql, {}, NOW)).resolves.toEqual({ added: 0, removed: 1 });
    // No read of the users table at all.
    expect(sql.calls).toHaveLength(3);
    expect(sql.calls[2].values).toEqual([['row-1']]);
  });

  test('is removed once the owner’s address no longer has an account', async () => {
    const sql = createMockSql([[], [], [row({ handler: 'ai_today' })]]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toEqual({
      added: 0,
      removed: 1,
    });
    expect(writes(sql)).toEqual(['DELETE FROM']);
  });
});

describe('the News Picks automation', () => {
  test('is added for the owner, switched off: daily at 06:00 UK time', async () => {
    const sql = createMockSql([[], [{ userId: USER }], [row({ handler: 'ai_today' })]]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toEqual({
      added: 1,
      removed: 0,
    });
    expect(sql.calls[3].values).toEqual([
      USER,
      'News Picks',
      'news_picks',
      'Refresh my news picks.',
      { type: 'cron', expression: '0 6 * * *', timeZone: 'Europe/London' },
      false,
      null,
    ]);
  });

  test('is left as it is once the owner has one, switched on or changed', async () => {
    const existing = [row({ handler: 'ai_today' }), row({ id: 'row-2', handler: 'news_picks' })];
    const sql = createMockSql([[], [{ userId: USER }], existing]);

    await syncSystemAutomations(sql, OWNER, NOW);

    expect(writes(sql)).toEqual([]);
  });

  test('is removed once the mailbox is no longer the owner’s', async () => {
    const sql = createMockSql([[], [], [row({ handler: 'news_picks' })]]);

    await expect(syncSystemAutomations(sql, OWNER, NOW)).resolves.toEqual({
      added: 0,
      removed: 1,
    });
  });
});

describe('for one person', () => {
  test('reads and writes only that person’s connection and automations', async () => {
    const sql = createMockSql([[connection()], [], []]);

    await syncSystemAutomations(sql, OWNER, NOW, USER);

    expect(sql.calls[0].values).toEqual([USER, USER]);
    expect(sql.calls[1].values).toEqual(['owner@example.com', USER, USER]);
    expect(sql.calls[2].values).toEqual([USER, USER]);
  });

  test('gives someone who is not the owner neither of the owner’s automations', async () => {
    // The owner lookup, narrowed to this person, finds no row.
    const sql = createMockSql([[], [], []]);

    await expect(syncSystemAutomations(sql, OWNER, NOW, OTHER)).resolves.toEqual({
      added: 0,
      removed: 0,
    });
    expect(writes(sql)).toEqual([]);
  });

  test('reads everyone’s when no person is named', async () => {
    const sql = createMockSql([[], []]);

    await syncSystemAutomations(sql, {}, NOW);

    expect(sql.calls[0].values).toEqual([null, null]);
    expect(sql.calls[1].values).toEqual([null, null]);
  });
});
