// System automations: scheduled jobs whose schedule is a setting kept
// somewhere else, run through the automations registry so they share its
// runner and its record of runs.
//
//   todoist_sync  one per Todoist connection. Hourly from 07:00 to 20:00 in
//                 the connection's time zone, switched by the connection's
//                 `enabled` (Settings > Tasks > Todoist).
//   ai_today      one, for the OWNER_EMAIL mailbox. The days, hours and
//                 interval of users.prefs -> 'enrichmentSettings' (Settings >
//                 AI), switched by its `schedule.enabled`.
//
// Those settings stay the one place a schedule is changed. This module makes
// the automations rows agree with them: it adds a row that is missing,
// rewrites one whose schedule or switch has changed, and removes one whose
// setting is gone. It runs at the start of every tick, and for one person
// whenever they list their automations, so a change in Settings shows on the
// Dashboard at once and takes effect within a tick.

import {
  DEFAULT_ENRICHMENT_SETTINGS,
  normalizeEnrichmentSettings,
} from '../../../shared/enrichmentSettings.js';
import { HANDLERS } from './handlers.js';
import { nextRunAt, normalizeTrigger } from './schedule.js';

const EVERY_DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
// The window the Todoist sync has always kept, and the zone it falls back to
// when the account's own cannot be read (cookie-web-tasks' todoistSync.js).
const TODOIST_HOURS = { intervalHours: 1, startHour: 7, endHour: 20 };
const DEFAULT_TIME_ZONE = 'Europe/London';

/**
 * @typedef {import('./schedule.js').Trigger} Trigger
 * @typedef {{userId: string, handler: string, trigger: Trigger, enabled: boolean}} Wanted
 */

/** @param {unknown} timeZone */
function todoistTrigger(timeZone) {
  const trigger = { type: 'interval', ...TODOIST_HOURS, days: EVERY_DAY };
  try {
    return normalizeTrigger({ ...trigger, timeZone });
  } catch {
    return normalizeTrigger({ ...trigger, timeZone: DEFAULT_TIME_ZONE });
  }
}

/**
 * The AI Today schedule as a trigger. Stored settings are read field by
 * field, so an old or hand-edited row can hold hours that do not make a
 * window; that answers null rather than stopping every other automation.
 *
 * @param {{intervalHours: number, startHour: number, endHour: number, days: readonly string[], timezone: string}} schedule
 */
function aiTodayTrigger(schedule) {
  try {
    return normalizeTrigger({
      type: 'interval',
      intervalHours: schedule.intervalHours,
      startHour: schedule.startHour,
      endHour: schedule.endHour,
      days: [...schedule.days],
      timeZone: schedule.timezone,
    });
  } catch {
    return null;
  }
}

/**
 * The system automations the settings call for, for one person or for all.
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
      trigger: todoistTrigger(connection.timeZone),
      enabled: Boolean(connection.enabled),
    });
  }
  const ownerEmail = String(env.OWNER_EMAIL ?? '')
    .trim()
    .toLowerCase();
  if (ownerEmail) {
    const [owner] = await sql`
      SELECT id AS "userId", prefs -> 'enrichmentSettings' AS settings
      FROM users
      WHERE lower(email) = ${ownerEmail} AND (${userId}::uuid IS NULL OR id = ${userId}::uuid)
      ORDER BY created_at
      LIMIT 1
    `;
    if (owner) {
      const stored = normalizeEnrichmentSettings(owner.settings).schedule;
      const trigger =
        aiTodayTrigger(stored) ?? aiTodayTrigger(DEFAULT_ENRICHMENT_SETTINGS.schedule);
      if (trigger) {
        wanted.push({
          userId: String(owner.userId),
          handler: 'ai_today',
          trigger,
          enabled: Boolean(stored.enabled),
        });
      }
    }
  }
  return wanted;
}

/** @param {unknown} stored @param {Trigger} trigger */
function sameTrigger(stored, trigger) {
  try {
    return JSON.stringify(normalizeTrigger(stored)) === JSON.stringify(trigger);
  } catch {
    return false;
  }
}

/**
 * Makes the system automations agree with the settings that own them.
 *
 * @param {import('postgres').Sql} sql
 * @param {{OWNER_EMAIL?: string}} env
 * @param {Date} now
 * @param {string | null} [userId] One person's, or everyone's when omitted.
 * @returns {Promise<{added: number, changed: number, removed: number}>}
 */
export async function syncSystemAutomations(sql, env, now, userId = null) {
  const wanted = await wantedAutomations(sql, env, userId);
  const existing = await sql`
    SELECT id, user_id AS "userId", handler, trigger, enabled, next_run_at AS "nextRunAt"
    FROM automations
    WHERE system AND (${userId}::uuid IS NULL OR user_id = ${userId}::uuid)
  `;
  const result = { added: 0, changed: 0, removed: 0 };
  /** @type {Set<string>} */
  const kept = new Set();
  for (const want of wanted) {
    const row = existing.find(
      (candidate) => String(candidate.userId) === want.userId && candidate.handler === want.handler,
    );
    if (!row) {
      // The unique index on (user_id, handler) settles two of these arriving
      // together: the second inserts nothing.
      await sql`
        INSERT INTO automations (user_id, name, handler, trigger, enabled, next_run_at, system)
        VALUES (${want.userId}, ${HANDLERS[want.handler].name}, ${want.handler},
                ${sql.json(want.trigger)}, ${want.enabled},
                ${want.enabled ? nextRunAt(want.trigger, now) : null}, true)
        ON CONFLICT (user_id, handler) WHERE system DO NOTHING
      `;
      result.added += 1;
      continue;
    }
    kept.add(String(row.id));
    const triggerChanged = !sameTrigger(row.trigger, want.trigger);
    if (!triggerChanged && Boolean(row.enabled) === want.enabled) continue;
    // As for a person's own automation: the next run is worked out afresh
    // only when the schedule changes or it is switched back on.
    let next = want.enabled ? row.nextRunAt : null;
    if (want.enabled && (triggerChanged || !row.enabled || !row.nextRunAt)) {
      next = nextRunAt(want.trigger, now);
    }
    await sql`
      UPDATE automations
      SET trigger = ${sql.json(want.trigger)}, enabled = ${want.enabled}, next_run_at = ${next},
          updated_at = now()
      WHERE id = ${row.id} AND system
    `;
    result.changed += 1;
  }
  const gone = existing.filter((row) => !kept.has(String(row.id))).map((row) => String(row.id));
  // A row with no setting behind it: Todoist was disconnected, or the
  // mailbox is no longer the owner's. Its runs go with it.
  for (const id of gone) {
    await sql`DELETE FROM automations WHERE id = ${id} AND system`;
    result.removed += 1;
  }
  return result;
}
