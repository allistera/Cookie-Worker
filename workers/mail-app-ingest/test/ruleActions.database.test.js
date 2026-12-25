import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { legacyRuleColumns } from '../../../shared/ruleActions.js';
import { enrichMessage, MAX_ENRICHMENT_ATTEMPTS } from '../src/enrich.js';
import { releaseHeldTasks, releaseStaleHeldTasks } from '../src/ruleActions.js';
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

describe.skipIf(!hasTestDatabase())('AI rules and held tasks after classification', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('rule actions after classification');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: owner });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** @param {Record<string, any>} [fields] */
  async function message(fields = {}) {
    return insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      subject: record.subject,
      from_name: record.fromName,
      from_address: sender,
      created_at: arrival,
      screening_status: 'allowed',
      ...fields,
    });
  }

  /**
   * A rule with its legacy columns mirrored the way the API writes them: a
   * conditions rule matching the record's subject, or an AI rule when a
   * prompt is given.
   * @param {Record<string, any>[]} actions
   * @param {{timeZone?: string, createdAt?: Date, prompt?: string}} [options]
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
        ...(options.prompt ? { kind: 'ai', prompt: options.prompt } : {}),
      })} RETURNING id`;
    if (!options.prompt) {
      await sql`
        INSERT INTO label_rule_conditions (rule_id, field, operator, value)
        VALUES (${id}, 'subject', 'contains', 'invoice')`;
    }
    for (const [position, action] of actions.entries()) {
      await sql`INSERT INTO label_rule_actions ${sql({ rule_id: id, position, ...action })}`;
    }
    return id;
  }

  /** @param {Record<string, any>[]} actions @param {{timeZone?: string, createdAt?: Date}} [options] */
  function aiRule(actions, options = {}) {
    return rule(actions, { ...options, prompt: 'Bills I have to pay' });
  }

  /** @param {string} name */
  async function category(name) {
    const [{ id }] = await sql`
      INSERT INTO email_categories (user_id, name, color)
      VALUES (${owner}, ${name}, '#000000') RETURNING id`;
    return id;
  }

  /** @param {string} messageId */
  function store(messageId) {
    return sql.begin((tx) => applyLabelRules(tx, owner, messageId, record));
  }

  /**
   * Runs classification with the model's answer stubbed.
   * @param {string} messageId
   * @param {Record<string, any>} [answer]
   */
  function enrich(messageId, answer = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          output_text: JSON.stringify({
            labels: [],
            spam_verdict: 'inbox',
            spam_score: 0.01,
            spam_reason: 'legitimate',
            priority: 'normal',
            category_id: null,
            rules: [],
            paper_trail: false,
            expiry: { type: 'none', confidence: 1 },
            preview: 'An invoice.',
            ...answer,
          }),
        }),
      })),
    );
    return enrichMessage(sql, { messageId: '<invoice>', ...record }, messageId, 'key');
  }

  /** @param {string} ruleId */
  function matches(ruleId) {
    return { rules: [{ id: ruleId, confidence: 0.95 }] };
  }

  /** @param {string} messageId */
  async function stored(messageId) {
    const [row] = await sql`
      SELECT is_starred, is_archived, category_id, scheduled_for FROM messages WHERE id = ${messageId}`;
    return row;
  }

  function tasks() {
    return sql`
      SELECT user_id, project_id, content, description, due_date::text AS due_date
      FROM task_items ORDER BY content`;
  }

  it('held task is created when not spam', async () => {
    // 23:30 UTC on the 15th is already the 16th in Auckland.
    await rule([{ type: 'create_task', task_due: 'today' }], { timeZone: 'Pacific/Auckland' });
    const id = await message();
    await store(id);

    await enrich(id);

    expect(await tasks()).toEqual([
      {
        user_id: owner,
        project_id: null,
        content: 'Your invoice',
        description: 'From: Billing <billing@example.com>',
        due_date: '2026-01-16',
      },
    ]);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('held task is dropped when spam', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);

    const result = await enrich(id, { spam_verdict: 'spam', spam_score: 0.99 });

    expect(result.verdict).toBe('spam');
    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('held task on mail blocked by the time it is released is dropped', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await sql`
      INSERT INTO sender_decisions (user_id, address, decision) VALUES (${owner}, ${sender}, 'blocked')`;
    await sql`UPDATE messages SET screening_status = 'allowed' WHERE id = ${id}`;

    await enrich(id);

    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('a user who ruled on spam first gets the held task released with their verdict', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const spam = await message();
    const notSpam = await message();
    await store(spam);
    await store(notSpam);
    await sql`
      INSERT INTO message_ai (message_id, status, provider, spam_verdict)
      VALUES (${spam}, 'completed', 'user', 'spam'), (${notSpam}, 'completed', 'user', 'inbox')`;

    await enrich(spam);
    await enrich(notSpam);

    expect(fetch).not.toHaveBeenCalled();
    expect(await tasks()).toHaveLength(1);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('AI rule creates its task directly, but not on spam', async () => {
    const ruleId = await aiRule([{ type: 'create_task', task_due: 'today' }], {
      timeZone: 'Europe/London',
    });
    const id = await message();
    const junk = await message();

    await enrich(id, matches(ruleId));
    await enrich(junk, { ...matches(ruleId), spam_verdict: 'spam', spam_score: 0.99 });

    expect(await tasks()).toEqual([
      {
        user_id: owner,
        project_id: null,
        content: 'Your invoice',
        description: 'From: Billing <billing@example.com>',
        due_date: '2026-01-15',
      },
    ]);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('overlapping enrichment runs create an AI-rule task once', async () => {
    const ruleId = await aiRule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await sql`
      INSERT INTO message_ai (message_id, status, provider) VALUES (${id}, 'pending', 'openai')`;
    // Both runs read the row as pending before either reaches its
    // transaction: the model answers only once both have asked.
    /** @type {() => void} */
    let answer = () => undefined;
    const bothAsked = new Promise((resolve) => {
      answer = () => resolve(undefined);
    });
    let asked = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        asked += 1;
        if (asked === 2) answer();
        await bothAsked;
        return {
          ok: true,
          json: async () => ({
            output_text: JSON.stringify({
              labels: [],
              spam_verdict: 'inbox',
              spam_score: 0.01,
              spam_reason: 'legitimate',
              priority: 'normal',
              category_id: null,
              rules: [{ id: ruleId, confidence: 0.95 }],
              paper_trail: false,
              expiry: { type: 'none', confidence: 1 },
              preview: 'An invoice.',
            }),
          }),
        };
      }),
    );
    const run = () => enrichMessage(sql, { messageId: '<invoice>', ...record }, id, 'key');

    const results = await Promise.all([run(), run()]);

    expect(asked).toBe(2);
    expect(results.map((result) => result.changed).sort()).toEqual([false, true]);
    expect(results.map((result) => result.verdict)).toEqual(['inbox', 'inbox']);
    expect(await tasks()).toHaveLength(1);
  });

  // The retry queue and the cron can both reach a message a slow run still holds.
  it('a failing run does not undo the sorting an overlapping run finished', async () => {
    const ruleId = await aiRule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await sql`
      INSERT INTO message_ai (message_id, status, provider) VALUES (${id}, 'pending', 'openai')`;
    /** @type {(response: any) => void} */
    let refuse = () => undefined;
    /** @type {() => void} */
    let slowRunAsked = () => undefined;
    const asked = new Promise((resolve) => {
      slowRunAsked = () => resolve(undefined);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        slowRunAsked();
        return new Promise((resolve) => {
          refuse = resolve;
        });
      }),
    );
    const slow = enrichMessage(sql, { messageId: '<invoice>', ...record }, id, 'key');
    const settled = expect(slow).rejects.toThrow();
    await asked;
    const refuseSlowRun = refuse;

    await enrich(id, matches(ruleId));
    refuseSlowRun({ ok: false, status: 400, json: async () => ({ error: { code: 'bad' } }) });
    await settled;

    const [row] = await sql`
      SELECT status, error_code, enrichment_attempts FROM message_ai WHERE message_id = ${id}`;
    expect(row).toEqual({ status: 'completed', error_code: null, enrichment_attempts: 0 });
    expect(await tasks()).toHaveLength(1);
  });

  it('AI rule push never fires on spam', async () => {
    const ruleId = await aiRule([{ type: 'send_push' }]);
    const id = await message();
    await sql`DELETE FROM browser_notification_events`;
    await sql`TRUNCATE realtime.pings`;

    await enrich(id, { ...matches(ruleId), spam_verdict: 'spam', spam_score: 0.99 });

    expect(await sql`SELECT 1 FROM browser_notification_events`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM realtime.pings WHERE payload ? 'event_id'`).toHaveLength(0);
  });

  it('AI rule push after the notification was acked adds no second event or ping', async () => {
    const ruleId = await aiRule([{ type: 'send_push' }]);
    const id = await message();
    // The browser acks the trigger's event, which deletes it, while
    // classification is still outstanding.
    await sql`DELETE FROM browser_notification_events WHERE message_id = ${id}`;
    await sql`TRUNCATE realtime.pings`;

    await enrich(id, matches(ruleId));

    expect(await sql`SELECT 1 FROM browser_notification_events`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM realtime.pings WHERE payload ? 'event_id'`).toHaveLength(0);
  });

  it('AI rule push forces the pending event without a second ping', async () => {
    await sql`INSERT INTO ntfy_subscriptions (user_id, topic) VALUES (${owner}, 'topic-1')`;
    const ruleId = await aiRule([{ type: 'send_push' }]);
    const id = await message();
    const [before] = await sql`SELECT event_id FROM browser_notification_events`;
    await sql`TRUNCATE realtime.pings`;

    await enrich(id, matches(ruleId));

    expect(await sql`SELECT event_id, force_notify FROM browser_notification_events`).toEqual([
      { event_id: before.event_id, force_notify: true },
    ]);
    expect(
      await sql`SELECT force_notify FROM ntfy_notification_events WHERE message_id = ${id}`,
    ).toEqual([{ force_notify: true }]);
    expect(await sql`SELECT 1 FROM realtime.pings WHERE payload ? 'event_id'`).toHaveLength(0);
  });

  it('AI rule push on a muted thread inserts a forced event and pings', async () => {
    const ruleId = await aiRule([{ type: 'send_push' }]);
    const thread = await insertThread(sql, { user_id: owner, is_muted: true });
    const id = await message({ thread_id: thread });
    expect(await sql`SELECT 1 FROM browser_notification_events`).toHaveLength(0);
    await sql`TRUNCATE realtime.pings`;

    await enrich(id, matches(ruleId));

    const [event] = await sql`
      SELECT event_id, force_notify FROM browser_notification_events WHERE message_id = ${id}`;
    expect(event.force_notify).toBe(true);
    const pings = await sql`SELECT payload FROM realtime.pings WHERE payload ? 'event_id'`;
    expect(pings).toEqual([{ payload: { op: 'INSERT', event_id: event.event_id } }]);
  });

  it('AI rule category replaces the classifier pick', async () => {
    const picked = await category('Picked');
    const ruled = await category('Ruled');
    const ruleId = await aiRule([{ type: 'set_category', category_id: ruled }, { type: 'star' }]);
    const id = await message();

    await enrich(id, { ...matches(ruleId), category_id: picked });

    expect(await stored(id)).toMatchObject({ category_id: ruled, is_starred: true });
  });

  it('hand-picked category beats an AI rule', async () => {
    const chosen = await category('Chosen');
    const ruled = await category('Ruled');
    const ruleId = await aiRule([{ type: 'set_category', category_id: ruled }]);
    const id = await message({ category_id: chosen });

    await enrich(id, matches(ruleId));

    expect((await stored(id)).category_id).toBe(chosen);
  });

  it('AI rule tags carry the rule and the model confidence', async () => {
    const [{ id: tag }] =
      await sql`INSERT INTO labels (user_id, name) VALUES (${owner}, 'Bills') RETURNING id`;
    const ruleId = await aiRule([{ type: 'apply_label', label_id: tag }]);
    const id = await message();

    await enrich(id, matches(ruleId));

    const labels = await sql`
      SELECT label_id, source, rule_id, round(confidence::numeric, 2)::float8 AS confidence
      FROM message_labels WHERE message_id = ${id}`;
    expect(labels).toEqual([{ label_id: tag, source: 'ai', rule_id: ruleId, confidence: 0.95 }]);
  });

  it('AI mark_done clears a conditions-rule snooze and forced push', async () => {
    await sql`INSERT INTO ntfy_subscriptions (user_id, topic) VALUES (${owner}, 'topic-1')`;
    const snoozeRule = await rule([{ type: 'snooze', days: 3 }]);
    const snoozed = await message();
    await store(snoozed);
    await sql`DELETE FROM label_rules WHERE id = ${snoozeRule}`;
    await rule([{ type: 'send_push' }]);
    const pushed = await message();
    await store(pushed);
    expect((await stored(snoozed)).scheduled_for).not.toBeNull();
    expect(
      await sql`SELECT force_notify FROM browser_notification_events WHERE message_id = ${pushed}`,
    ).toEqual([{ force_notify: true }]);
    const doneRule = await aiRule([{ type: 'mark_done' }]);

    await enrich(snoozed, matches(doneRule));
    await enrich(pushed, matches(doneRule));

    expect(await stored(snoozed)).toMatchObject({ is_archived: true, scheduled_for: null });
    expect(await stored(pushed)).toMatchObject({ is_archived: true, scheduled_for: null });
    expect(
      await sql`SELECT force_notify FROM browser_notification_events WHERE message_id = ${pushed}`,
    ).toEqual([{ force_notify: false }]);
    expect(
      await sql`SELECT force_notify FROM ntfy_notification_events WHERE message_id = ${pushed}`,
    ).toEqual([{ force_notify: false }]);
  });

  it('AI rule on already-done mail skips snooze and push', async () => {
    const snoozeRule = await aiRule([{ type: 'snooze', days: 2 }]);
    const pushRule = await aiRule([{ type: 'send_push' }, { type: 'star' }]);
    const id = await message({ is_archived: true });
    await sql`DELETE FROM browser_notification_events`;

    await enrich(id, {
      rules: [
        { id: snoozeRule, confidence: 0.95 },
        { id: pushRule, confidence: 0.95 },
      ],
    });

    expect(await stored(id)).toMatchObject({ is_starred: true, scheduled_for: null });
    expect(await sql`SELECT 1 FROM browser_notification_events`).toHaveLength(0);
  });

  it('task content for empty and long subjects', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const blank = await message({ subject: ' \t\n ', from_name: null });
    const long = await message({ subject: `  ${'é'.repeat(600)}  `, from_name: '' });
    await store(blank);
    await store(long);

    await sql.begin((tx) => releaseHeldTasks(tx, blank, 'inbox'));
    await sql.begin((tx) => releaseHeldTasks(tx, long, 'inbox'));

    const rows = await sql`SELECT content, description FROM task_items ORDER BY length(content)`;
    expect(rows).toEqual([
      { content: '(no subject)', description: `From: ${sender}` },
      { content: 'é'.repeat(500), description: `From: ${sender}` },
    ]);
  });

  it('retried enrichment creates one task', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);

    expect(await sql.begin((tx) => releaseHeldTasks(tx, id, 'inbox'))).toBe(1);
    expect(await sql.begin((tx) => releaseHeldTasks(tx, id, 'inbox'))).toBe(0);

    expect(await tasks()).toHaveLength(1);
  });

  /** @param {string} messageId @param {number} minutes */
  function ageFollowups(messageId, minutes) {
    return sql`
      UPDATE rule_task_followups SET created_at = now() - make_interval(mins => ${minutes})
      WHERE message_id = ${messageId}`;
  }

  /**
   * The message_ai row store.js writes beside every message, as
   * classification has left it.
   * @param {string} messageId
   * @param {Record<string, any>} fields
   */
  function classification(messageId, fields) {
    return sql`
      INSERT INTO message_ai ${sql({ message_id: messageId, provider: 'openai', ...fields })}`;
  }

  it('stale follow-up released as not-spam once classification gives up', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'failed', enrichment_attempts: MAX_ENRICHMENT_ATTEMPTS });
    await ageFollowups(id, 45);

    expect(await releaseStaleHeldTasks(sql)).toBe(1);

    expect(await tasks()).toHaveLength(1);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('stale follow-up on mail deleted before it was sorted is dropped', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'pending' });
    await sql`UPDATE messages SET is_deleted = true WHERE id = ${id}`;
    await ageFollowups(id, 25 * 60);

    expect(await releaseStaleHeldTasks(sql)).toBe(0);

    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('stale follow-up still awaiting classification is left alone', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const pending = await message();
    const retrying = await message();
    await store(pending);
    await store(retrying);
    await classification(pending, { status: 'pending' });
    await classification(retrying, {
      status: 'failed',
      enrichment_attempts: MAX_ENRICHMENT_ATTEMPTS - 1,
    });
    await ageFollowups(pending, 40);
    await ageFollowups(retrying, 40);

    expect(await releaseStaleHeldTasks(sql)).toBe(0);

    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(2);
  });

  it('follow-up held a day is released even while classification is pending', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'pending' });
    await ageFollowups(id, 25 * 60);

    expect(await releaseStaleHeldTasks(sql)).toBe(1);

    expect(await tasks()).toHaveLength(1);
  });

  it('fresh follow-up left alone', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'completed', spam_verdict: 'inbox' });
    await ageFollowups(id, 5);

    expect(await releaseStaleHeldTasks(sql)).toBe(0);

    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(1);
  });

  it('stale follow-up on spam dropped', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'completed', spam_verdict: 'spam' });
    await ageFollowups(id, 45);

    expect(await releaseStaleHeldTasks(sql)).toBe(0);

    expect(await tasks()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });

  it('stale follow-up with a not-spam verdict on record is released with it', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'completed', spam_verdict: 'review' });
    await ageFollowups(id, 45);

    expect(await releaseStaleHeldTasks(sql, 30)).toBe(1);
    expect(await releaseStaleHeldTasks(sql, 30)).toBe(0);
  });

  it('sweep skips a follow-up whose classification is being written', async () => {
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await classification(id, { status: 'completed', spam_verdict: 'inbox' });
    await ageFollowups(id, 45);
    // Enrichment holds the message_ai row until its transaction commits,
    // possibly with a spam verdict.
    const enrichment = await sql.reserve();
    try {
      await enrichment`BEGIN`;
      await enrichment`SELECT 1 FROM message_ai WHERE message_id = ${id} FOR UPDATE`;

      expect(await releaseStaleHeldTasks(sql)).toBe(0);
    } finally {
      await enrichment`ROLLBACK`;
      enrichment.release();
    }
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(1);
    expect(await releaseStaleHeldTasks(sql)).toBe(1);
  });

  it('a failing task insert is logged and never fails classification', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await rule([{ type: 'create_task', task_due: 'none' }]);
    const id = await message();
    await store(id);
    await sql`
      CREATE FUNCTION public.test_refuse_task() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'tasks table is broken'; END $$`;
    await sql`
      CREATE TRIGGER test_refuse_task BEFORE INSERT ON task_items
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_task()`;
    try {
      await expect(enrich(id)).resolves.toMatchObject({ changed: true });
    } finally {
      await sql`DROP TRIGGER test_refuse_task ON task_items`;
      await sql`DROP FUNCTION public.test_refuse_task()`;
    }

    const [ai] = await sql`SELECT status FROM message_ai WHERE message_id = ${id}`;
    expect(ai.status).toBe('completed');
    expect(await tasks()).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'rule_actions_failed',
        message_id: id,
        error: 'tasks table is broken',
      }),
    );
  });
});
