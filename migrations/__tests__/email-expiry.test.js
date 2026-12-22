import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import {
  getMessage,
  getMessageExpiry,
  patchMessage,
} from '../../workers/cookie-web-messages/src/messages.js';
import { fetchEmails } from '../../workers/cookie-web-emails/src/emails.js';
import {
  PURGE_LIMIT,
  purgeExpiredMail,
} from '../../workers/mail-app-ingest/src/emailExpirySweep.js';
import { expectContract } from '../../shared/test/contracts.js';

const owner = crypto.randomUUID();
const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);
/** @param {number} days */
const daysAgo = (days) => now - days * DAY;
const at = (/** @type {number} */ seconds) => new Date(seconds * 1000).toISOString();
const ON = { enabled: true, days: 14, enabledAt: daysAgo(100), daysChangedAt: daysAgo(100) };

describe.skipIf(!hasTestDatabase())('email expiry on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  /** @type {string} */
  let database;

  beforeAll(async () => {
    db = await createMigratedDatabase('email expiry');
    database = db.url;
    sql = postgres(database, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await settings({ promotion: ON });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await sql`TRUNCATE threads, labels, private_notes, drafts, scheduled_sends, calendar_invitations CASCADE`;
  });

  /** @param {any} emailExpiry */
  const settings = (emailExpiry) =>
    sql`UPDATE users SET prefs = ${sql.json({ emailExpiry })} WHERE id = ${owner}`;

  /**
   * An email that expired six days ago unless told otherwise, and has been due
   * to expire since it arrived. `armed: null` is mail no sweep has seen yet.
   */
  async function arrive({
    type = 'promotion',
    age = 20,
    processed = age,
    verdict = 'inbox',
    armed = age,
    ...values
  } = {}) {
    const thread = await insertThread(sql, { user_id: owner });
    const id = await insertMessage(sql, {
      user_id: owner,
      thread_id: thread,
      created_at: at(daysAgo(age)),
      expiry_armed_at: armed === null ? null : at(daysAgo(armed)),
      ...values,
    });
    await sql`INSERT INTO message_ai (message_id, spam_verdict, processed_at, expiry_type)
      VALUES (${id}, ${verdict}, ${at(daysAgo(processed))}, ${type})`;
    return { id: String(id), thread: String(thread) };
  }
  async function expiresAt(/** @type {{id: string}} */ { id }) {
    const [row] = await sql`SELECT message_expires_at(${id}) AS at`;
    return row.at && Math.round(row.at.getTime() / 1000);
  }
  const sweep = (createSql = () => postgres(database, { max: 1 })) =>
    purgeExpiredMail({ HYPERDRIVE: { connectionString: database } }, { createSql });
  const note = (/** @type {Record<string, string>} */ about) =>
    sql`INSERT INTO private_notes ${sql({ user_id: owner, body: 'Note', ...about })}`;
  const draftReplyTo = (/** @type {string} */ id) =>
    sql`INSERT INTO drafts (user_id, reply_to_message_id) VALUES (${owner}, ${id})`;
  async function isDeleted(/** @type {{id: string}} */ { id }) {
    const [row] = await sql`SELECT is_deleted FROM messages WHERE id = ${id}`;
    return row.is_deleted;
  }

  it('deletes mail past its days, marks search stale and leaves newer mail', async () => {
    const old = await arrive();
    const done = await arrive({ is_archived: true });
    const recent = await arrive({ age: 13 });
    expect(await expiresAt(old)).toBe(daysAgo(6));
    expect(await expiresAt(recent)).toBe(daysAgo(-1));
    await sweep();
    expect(await Promise.all([old, done, recent].map(isDeleted))).toEqual([true, true, false]);
    const [row] = await sql`SELECT search_indexed_at FROM messages WHERE id = ${old.id}`;
    expect(row.search_indexed_at).toBeNull();
  });

  it('arms and deletes mail whose expiry type a rule set, with no AI type', async () => {
    await settings({ code: { ...ON, days: 1 }, promotion: { ...ON, enabled: false } });
    const unseen = await arrive({ type: null, rule_expiry_type: 'code', armed: null });
    await sweep();
    const [row] = await sql`SELECT expiry_armed_at FROM messages WHERE id = ${unseen.id}`;
    expect(row.expiry_armed_at).not.toBeNull();
    const due = await arrive({ type: null, rule_expiry_type: 'code', armed: 3 });
    await sweep();
    expect(await Promise.all([unseen, due].map(isDeleted))).toEqual([false, true]);
  });

  it('uses each type’s own setting', async () => {
    await settings({ code: { ...ON, days: 1 }, promotion: { ...ON, enabled: false } });
    expect(await expiresAt(await arrive({ type: 'code' }))).toBe(daysAgo(19));
    expect(await expiresAt(await arrive())).toBeNull();
    expect(await expiresAt(await arrive({ type: 'other' }))).toBeNull();
    expect(await expiresAt(await arrive({ type: null }))).toBeNull();
  });

  it('never touches mail that arrived before the type was switched on', async () => {
    await settings({ promotion: { ...ON, enabledAt: daysAgo(19) } });
    expect(await expiresAt(await arrive({ age: 20 }))).toBeNull();
    expect(await expiresAt(await arrive({ age: 18 }))).toBe(daysAgo(4));
  });

  it('gives a day’s notice after the days change or a late classification', async () => {
    const message = await arrive();
    await settings({ promotion: { ...ON, days: 2, daysChangedAt: now } });
    expect(await expiresAt(message)).toBe(now + DAY);
    await settings({ promotion: ON });
    expect(await expiresAt(await arrive({ processed: 0 }))).toBe(now + DAY);
  });

  it('counts from release for mail that was held', async () => {
    const message = await arrive({ released_at: at(daysAgo(3)) });
    expect(await expiresAt(message)).toBe(daysAgo(-11));
  });

  it.each([
    ['starred', { is_starred: true }],
    ['kept', { is_kept: true }],
    ['sent', { is_sent: true }],
    ['snoozed, even once it has returned', { scheduled_for: at(daysAgo(15)) }],
    ['held', { screening_status: 'held' }],
    ['blocked', { screening_status: 'blocked' }],
    ['spam', { verdict: 'spam' }],
    ['already deleted', { is_deleted: true }],
  ])('never expires mail that is %s', async (_name, values) => {
    expect(await expiresAt(await arrive(values))).toBeNull();
  });

  it.each([
    [
      'in a conversation the owner wrote in',
      (m) => insertMessage(sql, { user_id: owner, thread_id: m.thread, is_sent: true }),
    ],
    ['with a note', (m) => note({ message_id: m.id })],
    ['in a conversation with a note', (m) => note({ thread_id: m.thread })],
    [
      'with a note on another email of its conversation',
      async (m) => {
        const sibling = await insertMessage(sql, { user_id: owner, thread_id: m.thread });
        await note({ message_id: sibling });
      },
    ],
    ['with a draft reply', (m) => draftReplyTo(m.id)],
    [
      'with a scheduled reply',
      (m) => sql`INSERT INTO scheduled_sends
        (user_id, to_addresses, subject, body_text, scheduled_for, reply_to_message_id)
        VALUES (${owner}, 'to@example.com', 'Re', '', now() + interval '1 day', ${m.id})`,
    ],
    [
      'with an open commitment',
      (m) => sql`INSERT INTO commitments (user_id, message_id, quote)
        VALUES (${owner}, ${m.id}, 'I will')`,
    ],
    [
      'carrying a calendar invitation',
      (m) => sql`INSERT INTO calendar_invitations
        (user_id, uid, organizer_address, title, start_at, end_at, message_id)
        VALUES (${owner}, ${crypto.randomUUID()}, 'olive@example.com', 'Meeting',
          now() + interval '1 day', now() + interval '25 hours', ${m.id})`,
    ],
    [
      'in Paper Trail',
      async (m) => {
        const [label] = await sql`INSERT INTO labels (user_id, name, kind)
          VALUES (${owner}, 'Paper Trail', 'system') RETURNING id`;
        await sql`INSERT INTO message_labels (message_id, label_id) VALUES (${m.id}, ${label.id})`;
      },
    ],
  ])('never expires mail %s', async (_name, /** @type {(m: any) => any} */ protect) => {
    const message = await arrive();
    expect(await expiresAt(message)).not.toBeNull();
    await protect(message);
    expect(await expiresAt(message)).toBeNull();
    await sweep();
    expect(await isDeleted(message)).toBe(false);
  });

  it.each([
    ['no settings', null],
    ['a string for a type', { promotion: 'on' }],
    ['a string for enabled', { promotion: { ...ON, enabled: 'true' } }],
    ['text days', { promotion: { ...ON, days: 'soon' } }],
    ['a missing start', { promotion: { enabled: true, days: 1 } }],
  ])('expires nothing with %s', async (_name, value) => {
    await settings(value);
    const message = await arrive();
    expect(await expiresAt(message)).toBeNull();
    await sweep();
    expect(await isDeleted(message)).toBe(false);
  });

  it('keeps out-of-range days within 1 to 365', async () => {
    const message = await arrive();
    await settings({ promotion: { ...ON, days: 0 } });
    expect(await expiresAt(message)).toBe(daysAgo(19));
    await settings({ promotion: { ...ON, days: 1e12 } });
    expect(await expiresAt(message)).toBe(daysAgo(-345));
  });

  it('deletes at most one batch per tick', async () => {
    await sql`
      WITH t AS (INSERT INTO threads (user_id, last_message_at)
          SELECT ${owner}, now() FROM generate_series(1, ${PURGE_LIMIT + 1}) RETURNING id),
        m AS (INSERT INTO messages (user_id, thread_id, from_address, sent_at, created_at, expiry_armed_at)
          SELECT ${owner}, id, 'sender@example.com', now(), ${at(daysAgo(20))}, ${at(daysAgo(20))} FROM t RETURNING id)
      INSERT INTO message_ai (message_id, expiry_type, processed_at)
      SELECT id, 'promotion', ${at(daysAgo(20))} FROM m`;
    const left = async () =>
      (await sql`SELECT count(*)::int AS n FROM messages WHERE NOT is_deleted`)[0].n;
    await sweep();
    expect(await left()).toBe(1);
    await sweep();
    expect(await left()).toBe(0);
  });

  // Choosing locks the message and its conversation, so a reply, draft or
  // note cannot land between choosing and deleting: it waits its turn.
  it('holds off a reply to mail it is deleting', async () => {
    const message = await arrive();
    const other = postgres(database, { max: 1 });
    /** @type {Promise<any> | undefined} */
    let reply;
    let landedEarly = true;
    try {
      await sweep(() =>
        interrupted(4, async () => {
          reply = other`INSERT INTO messages (user_id, thread_id, from_address, sent_at, is_sent)
            VALUES (${owner}, ${message.thread}, 'me@example.com', now(), true)`.then(
            () => 'landed',
          );
          landedEarly =
            (await Promise.race([reply, new Promise((r) => setTimeout(r, 300, 'waiting'))])) ===
            'landed';
        }),
      );
      expect(landedEarly).toBe(false);
      expect(await reply).toBe('landed');
      expect(await isDeleted(message)).toBe(true);
    } finally {
      await other.end();
    }
  });

  // The settings are not covered by those locks; the second statement's
  // snapshot is what sees them.
  it('keeps mail whose type is switched off after it was chosen', async () => {
    const message = await arrive();
    await sweep(() => interrupted(4, () => settings({ promotion: { ...ON, enabled: false } })));
    expect(await isDeleted(message)).toBe(false);
  });

  describe('a day’s notice', () => {
    it('is given to mail no sweep has seen', async () => {
      const message = await arrive({ armed: null });
      expect(await expiresAt(message)).toBeGreaterThanOrEqual(now + DAY);
      await sweep();
      expect(await isDeleted(message)).toBe(false);
      expect(await expiresAt(message)).toBeGreaterThanOrEqual(now + DAY);
      await sql`UPDATE messages SET expiry_armed_at = now() - interval '25 hours'`;
      await sweep();
      expect(await isDeleted(message)).toBe(true);
    });

    it.each([
      [
        'a star',
        (m) => sql`UPDATE messages SET is_starred = true WHERE id = ${m.id}`,
        (m) => sql`UPDATE messages SET is_starred = false WHERE id = ${m.id}`,
      ],
      [
        'a snooze',
        (m) => sql`UPDATE messages SET scheduled_for = now() + interval '1 day' WHERE id = ${m.id}`,
        (m) => sql`UPDATE messages SET scheduled_for = NULL WHERE id = ${m.id}`,
      ],
      ['a draft reply', (m) => draftReplyTo(m.id), () => sql`TRUNCATE drafts CASCADE`],
      ['a note', (m) => note({ message_id: m.id }), () => sql`TRUNCATE private_notes`],
    ])(
      'starts again when old mail loses %s',
      async (
        _name,
        /** @type {(m: any) => any} */ protect,
        /** @type {(m: any) => any} */ expose,
      ) => {
        const message = await arrive();
        await protect(message);
        await sweep();
        await expose(message);
        expect(await expiresAt(message)).toBeGreaterThanOrEqual(now + DAY);
        await sweep();
        await sweep();
        expect(await isDeleted(message)).toBe(false);
        expect(await expiresAt(message)).toBeGreaterThanOrEqual(now + DAY - 5);
      },
    );

    it('does not start again for mail that stayed due to expire', async () => {
      const message = await arrive({ age: 13 });
      await sweep();
      const [row] = await sql`SELECT expiry_armed_at FROM messages WHERE id = ${message.id}`;
      expect(Math.round(row.expiry_armed_at.getTime() / 1000)).toBe(daysAgo(13));
    });
  });

  it('survives settings no date can be made from', async () => {
    const message = await arrive();
    await settings({ promotion: { ...ON, enabledAt: 1e300, daysChangedAt: -1e15 } });
    expect(await expiresAt(message)).toBeNull();
    await settings({ promotion: { ...ON, daysChangedAt: 1e300 } });
    expect(await expiresAt(message)).toBe(daysAgo(6));
  });

  it('tells the owner’s other tabs about a Keep and a deletion, not about its own bookkeeping', async () => {
    const pings = async () => {
      const rows = await sql`DELETE FROM realtime.pings RETURNING topic`;
      return rows.map((row) => row.topic);
    };
    const message = await arrive({ armed: null });
    await pings();
    await sweep();
    expect(await pings()).toEqual([]);
    await patchMessage(sql, owner, { id: message.id, is_kept: true });
    expect(await pings()).toEqual([`inbox:${owner}`]);
    await arrive();
    await pings();
    await sweep();
    expect(await pings()).toEqual([`inbox:${owner}`]);
  });

  it('skips mail being changed as it runs, then respects the change', async () => {
    const message = await arrive();
    await sql.begin(async (tx) => {
      await tx`UPDATE messages SET is_starred = true WHERE id = ${message.id}`;
      await sweep();
    });
    await sweep();
    expect(await isDeleted(message)).toBe(false);
  });

  it('tells the reader the type and date, until the owner keeps the email', async () => {
    const message = await arrive({ age: 10 });
    const open = async () =>
      expectContract(
        'messages.get',
        await (await getMessage(sql, owner, message.id, { deferCalendar: true })).json(),
      );
    expect(await open()).toMatchObject({
      expiry_type: 'promotion',
      expires_at: at(daysAgo(-4)),
    });

    const stranger = await patchMessage(sql, crypto.randomUUID(), {
      id: message.id,
      is_kept: true,
    });
    expect(stranger.status).toBe(404);
    expect((await open()).expires_at).not.toBeNull();

    const lookup = await getMessageExpiry(sql, owner, message.id);
    expect(expectContract('messages.expiry', await lookup.json())).toEqual({
      expiry_type: 'promotion',
      expires_at: at(daysAgo(-4)),
    });
    expect((await getMessageExpiry(sql, crypto.randomUUID(), message.id)).status).toBe(404);

    const kept = await patchMessage(sql, owner, { id: message.id, is_kept: true });
    expect(kept.status).toBe(200);
    expect((await open()).expires_at).toBeNull();
  });

  it('brings back mail that was deleted just before the owner kept it', async () => {
    const message = await arrive();
    await sweep();
    expect(await isDeleted(message)).toBe(true);
    const kept = await patchMessage(sql, owner, { id: message.id, is_kept: true });
    expect((await kept.json()).message).toMatchObject({ is_deleted: false });
    await sweep();
    expect(await isDeleted(message)).toBe(false);
    // Mail the owner deleted stays deleted, kept or not.
    const [row] = await sql`SELECT expired_at FROM messages WHERE id = ${message.id}`;
    expect(row.expired_at).toBeNull();
    await sql`UPDATE messages SET is_deleted = true, is_kept = false WHERE id = ${message.id}`;
    await patchMessage(sql, owner, { id: message.id, is_kept: true });
    expect(await isDeleted(message)).toBe(true);

    // Restored some other way and deleted again by the owner, it is theirs.
    const restored = await arrive();
    await sweep();
    await sql`UPDATE messages SET is_deleted = false WHERE id = ${restored.id}`;
    await sql`UPDATE messages SET is_deleted = true WHERE id = ${restored.id}`;
    await patchMessage(sql, owner, { id: restored.id, is_kept: true });
    expect(await isDeleted(restored)).toBe(true);

    // And any other change leaves expired mail deleted.
    const other = await arrive();
    await sweep();
    await patchMessage(sql, owner, { id: other.id, is_starred: true });
    await patchMessage(sql, owner, { id: other.id, is_kept: true, is_deleted: true });
    expect(await isDeleted(other)).toBe(true);
  });

  describe('the batch functions', () => {
    /** @param {string} userId @param {string[] | null} ids */
    const batch = (userId, ids) =>
      sql`SELECT message_id, expires_at FROM message_expires_at_batch(${userId}, ${ids}::uuid[])`;
    /** @param {string} userId @param {string[] | null} ids */
    const dueBatch = (userId, ids) =>
      sql`SELECT message_id, due_at FROM message_expiry_due_batch(${userId}, ${ids}::uuid[])`;

    it('agrees with the per-message functions over a mixed batch', async () => {
      const due = await arrive();
      const starred = await arrive({ is_starred: true });
      const fresh = await arrive({ age: 1, armed: null });
      const unclassified = await arrive({ type: /** @type {any} */ (null) });
      const ids = [due, starred, fresh, unclassified].map((m) => m.id);

      const rows = await batch(owner, ids);
      expect(rows.map((row) => row.message_id).sort()).toEqual([due.id, fresh.id].sort());
      for (const message of [due, starred, fresh, unclassified]) {
        const row = rows.find((r) => r.message_id === message.id);
        expect(row ? Math.round(row.expires_at.getTime() / 1000) : null).toBe(
          await expiresAt(message),
        );
      }
      const dues = await dueBatch(owner, ids);
      for (const message of [due, starred, fresh, unclassified]) {
        const [one] = await sql`SELECT message_expiry_due(${message.id}) AS at`;
        const row = dues.find((r) => r.message_id === message.id);
        expect(row?.due_at ?? null).toEqual(one.at);
      }
    });

    it('returns nothing for another user’s message', async () => {
      const mine = await arrive();
      const stranger = crypto.randomUUID();
      await insertUser(sql, { id: stranger });
      try {
        expect(await batch(stranger, [mine.id])).toHaveLength(0);
        expect(await dueBatch(stranger, [mine.id])).toHaveLength(0);
        expect(await batch(owner, [mine.id])).toHaveLength(1);
      } finally {
        await sql`DELETE FROM users WHERE id = ${stranger}`;
      }
    });

    it('gives one row per message however often an id is repeated', async () => {
      const one = await arrive();
      const two = await arrive();
      const rows = await batch(owner, [one.id, two.id, one.id, one.id, two.id]);
      expect(rows.map((row) => row.message_id).sort()).toEqual([one.id, two.id].sort());
    });

    it('gives no rows for a NULL or empty array, or an unknown id', async () => {
      await arrive();
      expect(await batch(owner, null)).toHaveLength(0);
      expect(await batch(owner, [])).toHaveLength(0);
      expect(await batch(owner, [crypto.randomUUID()])).toHaveLength(0);
    });

    it('is not changed by a function planted in the caller’s search_path', async () => {
      const target = await arrive();
      const decoy = await arrive({ age: 2, armed: 2 });
      const before = await batch(owner, [target.id]);
      await sql.unsafe(`CREATE FUNCTION public.unnest(uuid[]) RETURNS SETOF uuid LANGUAGE sql
        AS $f$ SELECT '${decoy.id}'::uuid $f$`);
      try {
        expect(await batch(owner, [target.id])).toEqual(before);
        expect(await expiresAt(target)).toBe(daysAgo(6));
      } finally {
        await sql`DROP FUNCTION public.unnest(uuid[])`;
      }
    });

    it('shows its date in the inbox list, and only for mail that will expire', async () => {
      const expiring = await arrive({ age: 20 });
      const starred = await arrive({ age: 21, is_starred: true });
      const plain = await arrive({ age: 22, type: /** @type {any} */ (null) });
      await sql`UPDATE message_ai SET status = 'completed'`;

      const rows = await fetchEmails(sql, owner, 50, null, 'inbox');
      /** @param {{id: string}} message */
      const row = (message) => rows.find((r) => r.id === message.id);
      expect(row(expiring)?.expires_at).toBeInstanceOf(Date);
      expect(Math.round(row(expiring)?.expires_at.getTime() / 1000)).toBe(
        await expiresAt(expiring),
      );
      expect(row(starred)?.expires_at).toBeNull();
      expect(row(plain)?.expires_at).toBeNull();
    });
  });

  /** A client that runs `between` before the given statement of its transaction. */
  function interrupted(/** @type {number} */ statement, /** @type {() => any} */ between) {
    const client = postgres(database, { max: 1 });
    const begin = client.begin.bind(client);
    client.begin = /** @type {any} */ (
      (/** @type {any} */ work) =>
        begin((tx) => {
          let calls = 0;
          return work(async (/** @type {any} */ ...args) => {
            if (++calls === statement) await between();
            return /** @type {any} */ (tx)(...args);
          });
        })
    );
    return client;
  }
});
