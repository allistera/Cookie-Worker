// System automations: the jobs Cookie sets up for a person itself, so
// they need not be created by hand.
//
//   todoist_sync  one per Todoist connection: syncs the account, hourly from
//                 07:00 to 20:00 in the connection's time zone to begin with.
//   ai_today      one, for the OWNER_EMAIL mailbox: rebuilds AI Today, hourly
//                 from 09:00 to 19:00 UK time to begin with.
//   news_picks    one, for the OWNER_EMAIL mailbox: picks the last day's news,
//                 every hour. It starts switched off.
//
// Each starts with that AI Task and schedule and is the person's from then
// on: its task, schedule and switch are changed in Automations like any
// other, and nothing here writes over them. This module only adds one that
// is missing and removes one whose reason is gone. It runs at the start of
// every tick, and for one person whenever they list their automations.

import { nextRunAt, normalizeTrigger } from './schedule.js';

const DEFAULT_TIME_ZONE = 'Europe/London';

/** @type {Record<string, {name: string, instruction: string, expression: string}>} */
const SYSTEM_JOBS = {
  todoist_sync: {
    name: 'Todoist Sync',
    instruction: 'Sync my Todoist account with Cookie.',
    expression: '0 7-20 * * *',
  },
  ai_today: {
    name: 'AI Today Refresh',
    instruction: 'Rebuild AI Today.',
    expression: '0 9-19 * * *',
  },
  news_picks: {
    name: 'News Picks',
    instruction: 'Refresh my news picks.',
    expression: '0 * * * *',
  },
};

/**
 * @typedef {{userId: string, handler: string, timeZone: unknown, enabled: boolean}} Wanted
 */

/** @param {string} handler @param {unknown} timeZone */
function firstTrigger(handler, timeZone) {
  const trigger = { type: 'cron', expression: SYSTEM_JOBS[handler].expression };
  try {
    return normalizeTrigger({ ...trigger, timeZone });
  } catch {
    // A zone this runtime does not know, or none on the connection.
    return normalizeTrigger({ ...trigger, timeZone: DEFAULT_TIME_ZONE });
  }
}

/**
 * The system automations there is a reason for, for one person or for all.
 *
 * @param {import('postgres').Sql} sql
 * @param {{OWNER_EMAIL?: string}} env
 * @param {string | null} userId
 * @returns {Promise<Wanted[]>}
 */
async function wantedAutomations(sql, env, userId) {
  /** @type {Wanted[]} */
  const wanted = [];
  const connections = await sql`
    SELECT user_id AS "userId", enabled, time_zone AS "timeZone"
    FROM todoist_connections
    WHERE ${userId}::uuid IS NULL OR user_id = ${userId}::uuid
  `;
  for (const connection of connections) {
    wanted.push({
      userId: String(connection.userId),
      handler: 'todoist_sync',
      timeZone: connection.timeZone,
      // Whether the connection was made with its sync switched on.
      enabled: Boolean(connection.enabled),
    });
  }
  const ownerEmail = String(env.OWNER_EMAIL ?? '')
    .trim()
    .toLowerCase();
  if (ownerEmail) {
    const [owner] = await sql`
      SELECT id AS "userId"
      FROM users
      WHERE lower(email) = ${ownerEmail} AND (${userId}::uuid IS NULL OR id = ${userId}::uuid)
      ORDER BY created_at
      LIMIT 1
    `;
    if (owner) {
      const userId = String(owner.userId);
      wanted.push(
        { userId, handler: 'ai_today', timeZone: DEFAULT_TIME_ZONE, enabled: true },
        // Switched off, so its owner sees what a run costs before it is hourly.
        { userId, handler: 'news_picks', timeZone: DEFAULT_TIME_ZONE, enabled: false },
      );
    }
  }
  return wanted;
}

/**
 * Adds the system automations that are missing and removes the ones whose
 * reason is gone. One that exists is left exactly as the person has it.
 *
 * @param {import('postgres').Sql} sql
 * @param {{OWNER_EMAIL?: string}} env
 * @param {Date} now
 * @param {string | null} [userId] One person's, or everyone's when omitted.
 * @returns {Promise<{added: number, removed: number}>}
 */
export async function syncSystemAutomations(sql, env, now, userId = null) {
  const wanted = await wantedAutomations(sql, env, userId);
  const existing = await sql`
    SELECT id, user_id AS "userId", handler
    FROM automations
    WHERE system AND (${userId}::uuid IS NULL OR user_id = ${userId}::uuid)
  `;
  const result = { added: 0, removed: 0 };
  /** @type {Set<string>} */
  const kept = new Set();
  for (const want of wanted) {
    const row = existing.find(
      (candidate) => String(candidate.userId) === want.userId && candidate.handler === want.handler,
    );
    if (row) {
      kept.add(String(row.id));
      continue;
    }
    const job = SYSTEM_JOBS[want.handler];
    const trigger = firstTrigger(want.handler, want.timeZone);
    // The unique index on (user_id, handler) settles two of these arriving
    // together: the second inserts nothing.
    await sql`
      INSERT INTO automations
        (user_id, name, handler, instruction, trigger, enabled, next_run_at, system)
      VALUES (${want.userId}, ${job.name}, ${want.handler}, ${job.instruction},
              ${sql.json(trigger)}, ${want.enabled},
              ${want.enabled ? nextRunAt(trigger, now) : null}, true)
      ON CONFLICT (user_id, handler) WHERE system DO NOTHING
    `;
    result.added += 1;
  }
  const gone = existing.filter((row) => !kept.has(String(row.id))).map((row) => String(row.id));
  // A row with no reason behind it: Todoist was disconnected, or the mailbox
  // is no longer the owner's. Its runs go with it.
  if (gone.length > 0) {
    await sql`DELETE FROM automations WHERE id = ANY(${gone}) AND system`;
    result.removed += gone.length;
  }
  return result;
}
