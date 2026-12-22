import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { legacyRuleColumns } from '../../../shared/ruleActions.js';
import { applyLabelRules } from '../src/rules.js';

const owner = crypto.randomUUID();
const sender = 'billing@example.com';
const record = {
  subject: 'Your invoice',
  bodyText: 'Attached.',
  fromName: 'Billing',
  fromAddress: sender,
  recipients: { to: [] },
};
// 23:30 UTC on a winter evening: in London it is still the 15th.
const arrival = new Date('2026-01-15T23:30:00Z');

describe.skipIf(!hasTestDatabase())('conditions rules run every action at storage time', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('rule actions');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await sql`TRUNCATE realtime.pings`;
    await insertUser(sql, { id: owner });
  });

  /** @param {Record<string, any>} [thread] */
  async function message(thread = {}) {
    return insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner, ...thread }),
      subject: record.subject,
      from_name: record.fromName,
      from_address: sender,
      created_at: arrival,
      screening_status: 'allowed',
    });
  }

  /**
   * A rule matching the record's subject, with its legacy columns mirrored the
   * way the API writes them.
   * @param {Record<string, any>[]} actions
   * @param {{timeZone?: string, createdAt?: Date}} [options]
   */
  async function rule(actions, options = {}) {
    const legacy = legacyRuleColumns(/** @type {any} */ (actions));
    const [{ id }] = await sql`
      INSERT INTO label_rules ${sql({
        user_id: owner,
        action: legacy.action,
        label_id: legacy.label_id,
        time_zone: options.timeZone ?? 'UTC',
        created_at: options.createdAt ?? new Date(),
      })} RETURNING id`;
    await sql`
      INSERT INTO label_rule_conditions (rule_id, field, operator, value)
      VALUES (${id}, 'subject', 'contains', 'invoice')`;
    for (const [position, action] of actions.entries()) {
      await sql`INSERT INTO label_rule_actions ${sql({ rule_id: id, position, ...action })}`;
    }
    return id;
  }

  /** @param {string} name */
  async function label(name) {
    const [{ id }] =
      await sql`INSERT INTO labels (user_id, name) VALUES (${owner}, ${name}) RETURNING id`;
    return id;
  }

  /** @param {string} name */
  async function category(name) {
    const [{ id }] = await sql`
      INSERT INTO email_categories (user_id, name, color)
      VALUES (${owner}, ${name}, '#000000') RETURNING id`;
    return id;
  }

  /** @param {string} messageId */
  function apply(messageId) {
    return sql.begin((tx) => applyLabelRules(tx, owner, messageId, record));
  }

  /** @param {string} messageId */
  async function stored(messageId) {
    const [row] = await sql`
      SELECT is_starred, is_archived, is_unread, category_id, scheduled_for, rule_expiry_type
      FROM messages WHERE id = ${messageId}`;
    return row;
  }

  it('tag + star + category + snooze in one rule', async () => {
    const tag = await label('Bills');
    const bills = await category('Bills');
    const ruleId = await rule(
      [
        { type: 'apply_label', label_id: tag },
        { type: 'star' },
        { type: 'set_category', category_id: bills },
        { type: 'snooze', days: 3 },
      ],
      { timeZone: 'Europe/London' },
    );
    const id = await message();

    expect(await apply(id)).toBe(1);

    const labels = await sql`
      SELECT label_id, source, rule_id FROM message_labels WHERE message_id = ${id}`;
    expect(labels).toEqual([{ label_id: tag, source: 'rule', rule_id: ruleId }]);
    const row = await stored(id);
    expect(row.is_starred).toBe(true);
    expect(row.category_id).toBe(bills);
    expect(row.scheduled_for.toISOString()).toBe('2026-01-18T08:00:00.000Z');
  });

  it('snooze wakes on the local date after arrival, at 08:00 local time', async () => {
    // 23:30 UTC on the 15th is 12:30 on the 16th in Auckland (UTC+13 in January).
    await rule([{ type: 'snooze', days: 3 }], { timeZone: 'Pacific/Auckland' });
    const id = await message();
    await apply(id);
    expect((await stored(id)).scheduled_for.toISOString()).toBe('2026-01-18T19:00:00.000Z');
  });

  it('create_task is held, not created', async () => {
    await rule([{ type: 'create_task', task_due: 'today' }]);
    const id = await message();

    expect(await apply(id)).toBe(1);

    const [action] = await sql`SELECT id FROM label_rule_actions WHERE type = 'create_task'`;
    const held = await sql`SELECT user_id, message_id, action_id FROM rule_task_followups`;
    expect(held).toEqual([{ user_id: owner, message_id: id, action_id: action.id }]);
    expect(await sql`SELECT 1 FROM task_items`).toHaveLength(0);
    // A re-delivery holds no second task.
    await apply(id);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(1);
  });

  it('send_push on a muted thread inserts a forced event', async () => {
    await sql`INSERT INTO ntfy_subscriptions (user_id, topic) VALUES (${owner}, 'topic-1')`;
    await rule([{ type: 'send_push' }]);
    const id = await message({ is_muted: true });
    expect(await sql`SELECT 1 FROM browser_notification_events`).toHaveLength(0);
    await sql`TRUNCATE realtime.pings`;

    expect(await apply(id)).toBe(1);

    const [event] = await sql`
      SELECT event_id, force_notify FROM browser_notification_events WHERE message_id = ${id}`;
    expect(event.force_notify).toBe(true);
    const ntfy =
      await sql`SELECT force_notify FROM ntfy_notification_events WHERE message_id = ${id}`;
    expect(ntfy).toEqual([{ force_notify: true }]);
    const pings = await sql`SELECT payload, event, topic, private FROM realtime.pings`;
    expect(pings).toEqual([
      {
        payload: { op: 'INSERT', event_id: event.event_id },
        event: 'inbox-changed',
        topic: `inbox:${owner}`,
        private: true,
      },
    ]);
  });

  it('send_push forces the event the insert trigger already made, without a second ping', async () => {
    await rule([{ type: 'send_push' }]);
    const id = await message();
    const [before] = await sql`SELECT event_id FROM browser_notification_events`;
    await sql`TRUNCATE realtime.pings`;

    await apply(id);

    const events = await sql`SELECT event_id, force_notify FROM browser_notification_events`;
    expect(events).toEqual([{ event_id: before.event_id, force_notify: true }]);
    expect(await sql`SELECT 1 FROM realtime.pings WHERE payload ? 'event_id'`).toHaveLength(0);
  });

  it("mark_done in one rule cancels another rule's snooze", async () => {
    await rule([{ type: 'snooze', days: 2 }], { createdAt: new Date('2026-01-01T00:00:00Z') });
    await rule([{ type: 'mark_done' }], { createdAt: new Date('2026-01-02T00:00:00Z') });
    const id = await message();

    expect(await apply(id)).toBe(2);

    const row = await stored(id);
    expect(row).toMatchObject({ is_archived: true, is_unread: false, scheduled_for: null });
  });

  it("applies rules in creation order, so the later rule's category wins", async () => {
    const first = await category('First');
    const second = await category('Second');
    // The later rule gets the smaller id, so id order would pick the wrong one.
    const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
    for (const [index, categoryId] of [second, first].entries()) {
      const [{ id }] = await sql`
        INSERT INTO label_rules ${sql({
          id: ids[index],
          user_id: owner,
          created_at: new Date(index === 0 ? '2026-01-02T00:00:00Z' : '2026-01-01T00:00:00Z'),
        })} RETURNING id`;
      await sql`
        INSERT INTO label_rule_conditions (rule_id, field, operator, value)
        VALUES (${id}, 'subject', 'contains', 'invoice')`;
      await sql`
        INSERT INTO label_rule_actions (rule_id, type, category_id)
        VALUES (${id}, 'set_category', ${categoryId})`;
    }
    const id = await message();
    await apply(id);
    expect((await stored(id)).category_id).toBe(second);
  });

  it('blocked sender gets tags but no star', async () => {
    const tag = await label('Bills');
    await rule([{ type: 'apply_label', label_id: tag }, { type: 'star' }, { type: 'mark_done' }]);
    const id = await message();
    await sql`
      INSERT INTO sender_decisions (user_id, address, decision) VALUES (${owner}, ${sender}, 'blocked')`;
    await sql`UPDATE messages SET screening_status = 'allowed' WHERE id = ${id}`;

    expect(await apply(id)).toBe(1);

    expect(await sql`SELECT label_id FROM message_labels WHERE message_id = ${id}`).toEqual([
      { label_id: tag },
    ]);
    expect(await stored(id)).toMatchObject({ is_starred: false, is_archived: true });
  });

  it('held mail gets tags but no star', async () => {
    const tag = await label('Bills');
    await rule([{ type: 'apply_label', label_id: tag }, { type: 'star' }]);
    const id = await message();
    await sql`UPDATE messages SET screening_status = 'held' WHERE id = ${id}`;

    await apply(id);

    expect(await sql`SELECT 1 FROM message_labels WHERE message_id = ${id}`).toHaveLength(1);
    expect((await stored(id)).is_starred).toBe(false);
  });

  it('legacy rule without action rows still applies', async () => {
    const tag = await label('Bills');
    const [{ id: ruleId }] = await sql`
      INSERT INTO label_rules (user_id, label_id, action)
      VALUES (${owner}, ${tag}, 'apply_label') RETURNING id`;
    await sql`
      INSERT INTO label_rule_conditions (rule_id, field, operator, value)
      VALUES (${ruleId}, 'subject', 'contains', 'invoice')`;
    const id = await message();

    expect(await apply(id)).toBe(1);

    expect(await sql`SELECT label_id, rule_id FROM message_labels`).toEqual([
      { label_id: tag, rule_id: ruleId },
    ]);
  });

  it('rule whose only action was cascaded away does nothing', async () => {
    const bills = await category('Bills');
    await rule([{ type: 'set_category', category_id: bills }]);
    await sql`DELETE FROM email_categories WHERE id = ${bills}`;
    expect(await sql`SELECT 1 FROM label_rule_actions`).toHaveLength(0);
    const id = await message();

    expect(await apply(id)).toBe(0);

    expect(await stored(id)).toMatchObject({ category_id: null, is_archived: false });
    expect(await sql`SELECT 1 FROM message_labels`).toHaveLength(0);
  });

  it('bad time zone falls back to UTC', async () => {
    const ruleId = await rule([{ type: 'snooze', days: 3 }], { timeZone: 'Europe/London' });
    await sql`UPDATE label_rules SET time_zone = 'Mars/Olympus' WHERE id = ${ruleId}`;
    const id = await message();

    await expect(apply(id)).resolves.toBe(1);

    expect((await stored(id)).scheduled_for.toISOString()).toBe('2026-01-18T08:00:00.000Z');
  });

  it('a failing new action is dropped and logged, and the tags still store', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const tag = await label('Bills');
    await rule([{ type: 'apply_label', label_id: tag }, { type: 'star' }, { type: 'send_push' }]);
    const id = await message();
    await sql`
      CREATE FUNCTION public.test_refuse_event() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'events table is broken'; END $$`;
    await sql`
      CREATE TRIGGER test_refuse_event BEFORE INSERT OR UPDATE ON browser_notification_events
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_event()`;
    try {
      await expect(apply(id)).resolves.toBe(1);
    } finally {
      await sql`DROP TRIGGER test_refuse_event ON browser_notification_events`;
      await sql`DROP FUNCTION public.test_refuse_event()`;
    }

    expect(await sql`SELECT label_id FROM message_labels WHERE message_id = ${id}`).toEqual([
      { label_id: tag },
    ]);
    // The star ran in the same savepoint as the push, so it went with it.
    expect((await stored(id)).is_starred).toBe(false);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'rule_actions_failed',
        message_id: id,
        error: 'events table is broken',
      }),
    );
  });

  it('a time zone Intl knows but the database does not loses only the new actions', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Intl knows the old Asia/Calcutta alias; this server's tzdata does not.
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Calcutta' })).toBeTruthy();
    await expect(sql`SELECT now() AT TIME ZONE 'Asia/Calcutta'`).rejects.toThrow(/not recognized/);
    const tag = await label('Bills');
    await rule(
      [
        { type: 'apply_label', label_id: tag },
        { type: 'snooze', days: 3 },
      ],
      {
        timeZone: 'Asia/Calcutta',
      },
    );
    const id = await message();

    await expect(apply(id)).resolves.toBe(1);

    expect(await sql`SELECT 1 FROM message_labels WHERE message_id = ${id}`).toHaveLength(1);
    expect((await stored(id)).scheduled_for).toBeNull();
  });

  it('passes the stored zone name to the database, not the alias Intl resolves it to', async () => {
    // Intl resolves Asia/Kolkata to Asia/Calcutta, which the database lacks.
    await rule([{ type: 'snooze', days: 3 }], { timeZone: 'Asia/Kolkata' });
    const id = await message();
    await apply(id);
    // 23:30 UTC on the 15th is 05:00 on the 16th in India (UTC+5:30).
    expect((await stored(id)).scheduled_for.toISOString()).toBe('2026-01-19T02:30:00.000Z');
  });

  it('a UTC offset instead of a zone name falls back to UTC', async () => {
    // Postgres reads '+05:30' POSIX-style, as five and a half hours west.
    await rule([{ type: 'snooze', days: 3 }], { timeZone: '+05:30' });
    const id = await message();
    await apply(id);
    expect((await stored(id)).scheduled_for.toISOString()).toBe('2026-01-18T08:00:00.000Z');
  });

  it('set_expiry writes the rule expiry type', async () => {
    await rule([{ type: 'set_expiry', expiry_type: 'promotion' }]);
    const id = await message();
    await apply(id);
    expect((await stored(id)).rule_expiry_type).toBe('promotion');
  });
});
