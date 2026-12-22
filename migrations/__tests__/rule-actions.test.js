import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import {
  createDatabaseBefore,
  createMigratedDatabase,
  hasTestDatabase,
} from '../../test/database/index.js';

const MIGRATION = '0145_rule_actions.sql';
const DAY = 86_400_000;

describe.skipIf(!hasTestDatabase())('0145 rule actions: backfill', () => {
  /** @type {Awaited<ReturnType<typeof createDatabaseBefore>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {Record<string, any>[]} */
  let actions;
  let labelId = '';
  let tagRule = '';
  let doneRule = '';

  beforeAll(async () => {
    db = await createDatabaseBefore('rule actions backfill', MIGRATION);
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    const user = await insertUser(sql);
    [{ id: labelId }] =
      await sql`INSERT INTO labels (user_id, name) VALUES (${user}, 'Receipts') RETURNING id`;
    [{ id: tagRule }] = await sql`INSERT INTO label_rules (user_id, label_id, action, name)
      VALUES (${user}, ${labelId}, 'apply_label', 'tag') RETURNING id`;
    [{ id: doneRule }] = await sql`INSERT INTO label_rules (user_id, action, name)
      VALUES (${user}, 'mark_done', 'done') RETURNING id`;
    db.migrateRest();
    actions = await sql`SELECT * FROM label_rule_actions ORDER BY rule_id, position`;
  }, 180_000);
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('backfills one action per existing rule', async () => {
    expect(actions).toHaveLength(2);
    const tag = actions.filter((a) => a.rule_id === tagRule);
    const done = actions.filter((a) => a.rule_id === doneRule);
    expect(tag).toHaveLength(1);
    expect(tag[0]).toMatchObject({ type: 'apply_label', label_id: labelId, position: 0 });
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ type: 'mark_done', label_id: null, position: 0 });
    const rules = await sql`SELECT id, time_zone FROM label_rules`;
    expect(rules.map((r) => r.time_zone)).toEqual(['UTC', 'UTC']);
  });
});

describe.skipIf(!hasTestDatabase())('0145 rule actions on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {string} */
  let owner;

  beforeAll(async () => {
    db = await createMigratedDatabase('rule actions');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    owner = await insertUser(sql);
  });

  async function label(name = 'Tag') {
    const [row] =
      await sql`INSERT INTO labels (user_id, name) VALUES (${owner}, ${name}) RETURNING id`;
    return String(row.id);
  }
  /** @param {string | null} labelId */
  async function rule(labelId = null) {
    const [row] = await sql`INSERT INTO label_rules (user_id, label_id, action)
      VALUES (${owner}, ${labelId}, 'apply_label') RETURNING id`;
    return String(row.id);
  }
  /** @param {string} ruleId @param {Record<string, any>} fields */
  const action = (ruleId, fields) =>
    sql`INSERT INTO label_rule_actions ${sql({ rule_id: ruleId, ...fields })}`;

  it('params check rejects mismatched parameters', async () => {
    const id = await rule();
    const tag = await label();
    await expect(action(id, { type: 'star', label_id: tag })).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'label_rule_actions_params_ck',
    });
    await expect(action(id, { type: 'snooze', days: 31 })).rejects.toMatchObject({ code: '23514' });
    await expect(action(id, { type: 'snooze' })).rejects.toMatchObject({ code: '23514' });
    await expect(action(id, { type: 'apply_label' })).rejects.toMatchObject({ code: '23514' });
    await action(id, { type: 'snooze', days: 30 });
  });

  it('one star per rule', async () => {
    const id = await rule();
    await action(id, { type: 'star' });
    await expect(action(id, { type: 'star', position: 1 })).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('allows several tags but not the same label twice', async () => {
    const id = await rule();
    const a = await label('A');
    const b = await label('B');
    await action(id, { type: 'apply_label', label_id: a });
    await action(id, { type: 'apply_label', label_id: b, position: 1 });
    await expect(
      action(id, { type: 'apply_label', label_id: a, position: 2 }),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('deleting a label removes its action but keeps the rule', async () => {
    const tag = await label();
    const id = await rule(tag);
    await action(id, { type: 'apply_label', label_id: tag });
    await action(id, { type: 'star', position: 1 });
    await sql`DELETE FROM labels WHERE id = ${tag}`;
    const rules = await sql`SELECT label_id FROM label_rules WHERE id = ${id}`;
    expect(rules).toHaveLength(1);
    expect(rules[0].label_id).toBeNull();
    const left = await sql`SELECT type FROM label_rule_actions WHERE rule_id = ${id}`;
    expect(left.map((r) => r.type)).toEqual(['star']);
  });

  describe('rule expiry type', () => {
    async function oldMessage(/** @type {string | null} */ ruleType) {
      await sql`UPDATE users SET prefs = ${sql.json({
        emailExpiry: {
          promotion: {
            enabled: true,
            days: 1,
            enabledAt: Math.floor((Date.now() - 100 * DAY) / 1000),
            daysChangedAt: Math.floor((Date.now() - 100 * DAY) / 1000),
          },
        },
      })} WHERE id = ${owner}`;
      const thread = await insertThread(sql, { user_id: owner });
      const id = await insertMessage(sql, {
        user_id: owner,
        thread_id: thread,
        created_at: new Date(Date.now() - 20 * DAY).toISOString(),
        rule_expiry_type: ruleType,
      });
      await sql`INSERT INTO message_ai (message_id, spam_verdict, processed_at, expiry_type)
        VALUES (${id}, 'inbox', ${new Date(Date.now() - 20 * DAY).toISOString()}, NULL)`;
      return String(id);
    }
    const due = async (/** @type {string} */ id) =>
      (await sql`SELECT message_expiry_due(${id}) AS at`)[0].at;

    it('makes mail expire and survives a classifier type', async () => {
      const id = await oldMessage('promotion');
      expect(await due(id)).not.toBeNull();
      expect(await due(await oldMessage(null))).toBeNull();
    });

    it('Paper Trail still protects rule-expired mail', async () => {
      const id = await oldMessage('promotion');
      const [paper] = await sql`INSERT INTO labels (user_id, name, kind)
        VALUES (${owner}, 'Paper Trail', 'system') RETURNING id`;
      await sql`INSERT INTO message_labels (message_id, label_id) VALUES (${id}, ${paper.id})`;
      expect(await due(id)).toBeNull();
    });

    it('rejects an unknown rule expiry type', async () => {
      await expect(oldMessage('nonsense')).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('has the new columns and follow-up table, closed to anon and authenticated', async () => {
    const [cols] = await sql`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE (table_name, column_name) IN
        (('browser_notification_events', 'force_notify'),
         ('ntfy_notification_events', 'force_notify'),
         ('label_rules', 'time_zone'))`;
    expect(cols.n).toBe(3);
    const tables = await sql`SELECT c.relname, c.relrowsecurity,
        has_table_privilege('authenticated', c.oid, 'SELECT') AS authed,
        has_table_privilege('anon', c.oid, 'SELECT') AS anon
      FROM pg_class c WHERE c.relname IN ('label_rule_actions', 'rule_task_followups')`;
    expect(tables).toHaveLength(2);
    for (const t of tables)
      expect(t).toMatchObject({ relrowsecurity: true, authed: false, anon: false });
  });

  it('cascades a task follow-up with its action', async () => {
    const id = await rule();
    await action(id, { type: 'create_task', task_due: 'today' });
    const [{ id: actionId }] = await sql`SELECT id FROM label_rule_actions WHERE rule_id = ${id}`;
    const thread = await insertThread(sql, { user_id: owner });
    const message = await insertMessage(sql, { user_id: owner, thread_id: thread });
    await sql`INSERT INTO rule_task_followups (user_id, message_id, action_id)
      VALUES (${owner}, ${message}, ${actionId})`;
    await expect(
      sql`INSERT INTO rule_task_followups (user_id, message_id, action_id)
        VALUES (${owner}, ${message}, ${actionId})`,
    ).rejects.toMatchObject({ code: '23505' });
    await sql`DELETE FROM label_rule_actions WHERE id = ${actionId}`;
    expect(await sql`SELECT 1 FROM rule_task_followups`).toHaveLength(0);
  });
});
