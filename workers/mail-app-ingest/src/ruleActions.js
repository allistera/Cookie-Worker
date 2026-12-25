// Loads the actions of the mail rules that matched one email and applies the
// merged plan (shared/ruleActions.js) inside the caller's transaction. Shared by
// conditions rules at storage time (rules.js) and AI rules after
// classification (enrich.js), so the two paths cannot drift.

import { actionsFromLegacy } from '../../../shared/ruleActions.js';
import { validInvitationTimeZone } from '../../../shared/calendarInvitation.js';
// enrich.js imports this module too; the constant is read only at call time.
import { MAX_ENRICHMENT_ATTEMPTS } from './enrich.js';

/**
 * @typedef {import('../../../shared/ruleActions.js').RuleAction & {id: string}} StoredRuleAction
 */

/**
 * The stored time zone and actions of each rule. A rule with no action rows
 * was written by an API built before label_rule_actions, so its legacy
 * action/label_id columns stand in. Those columns cannot bring back an action
 * that was cascaded away: the label foreign key is SET NULL, so an
 * apply_label mirror whose label went yields no actions.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string[]} ruleIds
 * @returns {Promise<Map<string, {timeZone: string, actions: StoredRuleAction[]}>>}
 */
export async function loadRuleActions(tx, ruleIds) {
  /** @type {Map<string, {timeZone: string, actions: StoredRuleAction[]}>} */
  const rules = new Map();
  if (!ruleIds.length) return rules;
  const rows = await tx`
    SELECT r.id AS rule_id, r.time_zone, r.action AS legacy_action,
           r.label_id AS legacy_label_id,
           a.id, a.type, a.label_id, a.category_id, a.days, a.expiry_type, a.task_due
    FROM label_rules r
    LEFT JOIN label_rule_actions a ON a.rule_id = r.id
    WHERE r.id = ANY(${ruleIds}::uuid[])
    ORDER BY r.id, a.position, a.id
  `;
  for (const row of rows) {
    let rule = rules.get(row.rule_id);
    if (!rule) {
      rule = { timeZone: row.time_zone || 'UTC', actions: [] };
      rules.set(row.rule_id, rule);
    }
    if (row.type) {
      rule.actions.push(
        /** @type {StoredRuleAction} */ (
          Object.fromEntries(
            Object.entries({
              id: row.id,
              type: row.type,
              label_id: row.label_id,
              category_id: row.category_id,
              days: row.days,
              expiry_type: row.expiry_type,
              task_due: row.task_due,
            }).filter(([, value]) => value !== null && value !== undefined),
          )
        ),
      );
    } else {
      rule.actions = actionsFromLegacy(row.legacy_action, row.legacy_label_id).map((action) => ({
        ...action,
        // Legacy rules can only tag and mark done, which never need an id.
        id: '',
      }));
    }
  }
  return rules;
}

// task_items.content has no length check; this matches what the task UI
// accepts.
const MAX_TASK_CONTENT = 500;

/**
 * Applies a merged rule plan to one message.
 *
 * Tags and mark done run on any mail, as they always have. Every other action
 * runs only on mail that is screened in (screening_status = 'allowed') from a
 * sender the owner has not blocked, inside a savepoint, so a failing one is
 * logged and dropped while the message still stores. A stored time zone the
 * runtime does not know (renamed in tzdata, say) falls back to UTC.
 *
 * In the store phase, tasks are held as rule_task_followups rows until the
 * spam verdict is known (releaseHeldTasks). In the enrich phase the verdict is
 * known, so tasks are created directly, each in the time zone of its own rule
 * (ctx.ruleTimeZones); a category fills only an empty one, so a category the
 * owner picked while classification ran keeps the final say; and mark done
 * also cancels a snooze and a forced push that conditions rules set.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {{userId: string, messageUuid: string, timeZone: string, phase: 'store' | 'enrich', ruleTimeZones?: Map<string, string>}} ctx
 * @param {import('../../../shared/ruleActions.js').RulePlan} plan
 * @returns {Promise<void>}
 */
export async function applyRulePlan(tx, ctx, plan) {
  const { userId, messageUuid } = ctx;
  const enriching = ctx.phase === 'enrich';
  const source = enriching ? 'ai' : 'rule';

  for (const { labelId, ruleId } of plan.labels) {
    await tx`
      INSERT INTO message_labels (message_id, label_id, source, rule_id)
      SELECT ${messageUuid}, l.id, ${source}, ${ruleId}
      FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId}
      ON CONFLICT (message_id, label_id) DO NOTHING
    `;
  }

  if (plan.done && enriching) {
    // Done mail is not snoozed or pushed, so marking it done after storage
    // takes back what conditions rules did there.
    await tx`
      UPDATE messages
      SET is_archived = true, is_unread = false, scheduled_for = NULL
      WHERE id = ${messageUuid} AND user_id = ${userId}
    `;
    await guarded(tx, messageUuid, (sp) => unforcePush(sp, messageUuid));
  } else if (plan.done) {
    await tx`
      UPDATE messages
      SET is_archived = true, is_unread = false
      WHERE id = ${messageUuid} AND user_id = ${userId}
    `;
  }

  const changesMessage =
    plan.star || plan.categoryId !== null || plan.snoozeDays !== null || plan.expiryType !== null;
  const hasTasks = plan.tasks.length > 0;
  if (!changesMessage && !hasTasks && !plan.push) return;

  const target = await ruleTarget(tx, userId, messageUuid);
  if (!target) return;

  // The new actions run in a savepoint: one that fails (a time zone this
  // database's tzdata lacks, a broken notification table) loses only these
  // actions, never the message the storage transaction is writing.
  await guarded(tx, messageUuid, async (sp) => {
    if (changesMessage) {
      const timeZone = ruleTimeZone(ctx.timeZone);
      // Snooze wakes at 08:00 local time, the given number of days after the
      // local date the mail arrived on. Mail already done is not snoozed.
      await sp`
        UPDATE messages m
        SET is_starred = m.is_starred OR ${plan.star},
            category_id = CASE WHEN ${enriching}
              THEN COALESCE(m.category_id, (SELECT c.id FROM email_categories c
                WHERE c.id = ${plan.categoryId}::uuid AND c.user_id = ${userId}))
              ELSE COALESCE((SELECT c.id FROM email_categories c
                WHERE c.id = ${plan.categoryId}::uuid AND c.user_id = ${userId}), m.category_id)
            END,
            scheduled_for = CASE
              WHEN ${plan.snoozeDays}::int IS NULL OR m.is_archived THEN m.scheduled_for
              ELSE ((COALESCE(m.released_at, m.created_at) AT TIME ZONE ${timeZone})::date
                    + ${plan.snoozeDays}::int + time '08:00') AT TIME ZONE ${timeZone}
            END,
            rule_expiry_type = COALESCE(${plan.expiryType}::text, m.rule_expiry_type)
        WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
      `;
    }

    if (hasTasks && !enriching) {
      for (const task of plan.tasks) {
        await sp`
          INSERT INTO rule_task_followups (user_id, message_id, action_id)
          VALUES (${userId}, ${messageUuid}, ${task.actionId})
          ON CONFLICT (message_id, action_id) DO NOTHING
        `;
      }
    } else if (hasTasks) {
      await createTasks(
        sp,
        userId,
        messageUuid,
        target,
        plan.tasks.map((task) => ({
          timeZone: ctx.ruleTimeZones?.get(task.ruleId) ?? 'UTC',
          due: task.due,
        })),
      );
    }

    if (plan.push) await forcePush(sp, userId, messageUuid, enriching);
  });
}

/**
 * Creates the tasks that conditions rules held at storage time, now that the
 * spam verdict is known, and deletes the follow-ups so a retried enrichment
 * creates none twice. Spam gets no task, and nor does mail that is no longer
 * screened in, was deleted, or whose sender was blocked meanwhile. Never throws: a task
 * that fails to insert is logged and dropped, and any other failure is logged
 * and leaves the follow-ups for the stale-task sweep.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} messageUuid
 * @param {string} verdict
 * @returns {Promise<number>} The number of tasks created.
 */
export async function releaseHeldTasks(tx, messageUuid, verdict) {
  try {
    return await tx.savepoint(async (sp) => {
      // Deleting first claims the rows: a concurrent release waits on them,
      // then finds nothing to create.
      const held = await sp`
        DELETE FROM rule_task_followups f
        USING label_rule_actions a, label_rules r
        WHERE f.message_id = ${messageUuid} AND a.id = f.action_id AND r.id = a.rule_id
        RETURNING f.user_id, a.task_due, r.time_zone, r.created_at, a.position
      `;
      if (!held.length || verdict === 'spam') return 0;
      held.sort((a, b) => a.created_at - b.created_at || a.position - b.position);
      const userId = String(held[0].user_id);
      const target = await ruleTarget(sp, userId, messageUuid);
      if (!target) return 0;
      return createTasks(
        sp,
        userId,
        messageUuid,
        target,
        held
          .filter((row) => String(row.user_id) === userId)
          .map((row) => ({ timeZone: row.time_zone || 'UTC', due: row.task_due || 'none' })),
      );
    });
  } catch (error) {
    logFailure(messageUuid, error);
    return 0;
  }
}

/**
 * The safety net for mail whose classification never completes (quota
 * deferral, permanent failure, OpenAI unavailable): releases follow-ups held
 * longer than the cutoff once classification has stopped trying, with the
 * verdict on record, or as not-spam when there is none. Classification has
 * stopped when the message_ai row is completed (an earlier release failed)
 * or has failed MAX_ENRICHMENT_ATTEMPTS times; until then the retry sweep's
 * outcome decides. OpenAI being unavailable counts no attempt, so a row can
 * stay pending for good: after a day a follow-up is released whatever the
 * row says.
 *
 * Opens its own transaction. Follow-ups or classification rows another
 * transaction holds are skipped (FOR UPDATE SKIP LOCKED) and met again next
 * tick: enrichment locks the message_ai row while it writes the verdict, so
 * the sweep never acts on one about to change. At most 100 follow-ups, and so
 * at most 100 messages, are taken per call.
 *
 * @param {import('postgres').Sql} sql
 * @param {number} [olderThanMinutes]
 * @returns {Promise<number>} The number of tasks created.
 */
export async function releaseStaleHeldTasks(sql, olderThanMinutes = 30) {
  return sql.begin(async (tx) => {
    // store.js writes message_ai with every message, so the inner join
    // drops nothing.
    const stale = await tx`
      SELECT f.message_id, COALESCE(ai.spam_verdict, 'inbox') AS verdict
      FROM rule_task_followups f
      JOIN message_ai ai ON ai.message_id = f.message_id
      WHERE f.created_at < now() - make_interval(mins => ${olderThanMinutes})
        AND (
          ai.status = 'completed'
          OR (ai.status = 'failed' AND ai.enrichment_attempts >= ${MAX_ENRICHMENT_ATTEMPTS})
          OR f.created_at < now() - interval '24 hours'
        )
      ORDER BY f.created_at
      LIMIT 100
      FOR UPDATE OF f, ai SKIP LOCKED
    `;
    /** @type {Map<string, string>} */
    const verdicts = new Map();
    for (const row of stale) verdicts.set(String(row.message_id), String(row.verdict));
    let created = 0;
    for (const [messageId, verdict] of verdicts) {
      created += await releaseHeldTasks(tx, messageId, verdict);
    }
    return created;
  });
}

/**
 * The fields a task is written from, or null when rules may not act on the
 * message: it is not screened in, was deleted, or its sender is blocked.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 * @returns {Promise<{subject: string | null, from_name: string | null, from_address: string} | null>}
 */
async function ruleTarget(tx, userId, messageUuid) {
  const [row] = await tx`
    SELECT m.subject, m.from_name, m.from_address,
           m.screening_status = 'allowed' AND NOT m.is_deleted AND NOT EXISTS (
             SELECT 1 FROM effective_sender_decision(m.user_id, m.from_address) sender
             WHERE sender.decision = 'blocked'
           ) AS eligible
    FROM messages m
    WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
  `;
  return row?.eligible ? /** @type {any} */ (row) : null;
}

/**
 * Inbox tasks for one message: the subject, or '(no subject)', as content and
 * the sender as description. A 'today' task is due on the local date the mail
 * arrived on. Each task has its own savepoint, so one that fails is logged and
 * dropped and the rest still go in.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 * @param {{subject: string | null, from_name: string | null, from_address: string}} message
 * @param {{timeZone: string, due: string}[]} tasks
 * @returns {Promise<number>}
 */
async function createTasks(tx, userId, messageUuid, message, tasks) {
  const subject = Array.from((message.subject ?? '').trim());
  const content = subject.length ? subject.slice(0, MAX_TASK_CONTENT).join('') : '(no subject)';
  const name = (message.from_name ?? '').trim();
  const description = name
    ? `From: ${name} <${message.from_address}>`
    : `From: ${message.from_address}`;
  let created = 0;
  for (const task of tasks) {
    // A NULL zone makes a NULL date, so a task with no due date never needs
    // the database to know the zone.
    const dueZone = task.due === 'today' ? ruleTimeZone(task.timeZone) : null;
    const rows = await guarded(
      tx,
      messageUuid,
      (sp) => sp`
        INSERT INTO task_items (user_id, project_id, content, description, due_date)
        SELECT m.user_id, NULL, ${content}, ${description},
               (COALESCE(m.released_at, m.created_at) AT TIME ZONE ${dueZone}::text)::date
        FROM messages m
        WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
        RETURNING id
      `,
    );
    created += rows?.length ?? 0;
  }
  return created;
}

/**
 * Runs work in a savepoint; a failure is logged and rolled back to it, never
 * thrown into the caller's transaction.
 *
 * @template T
 * @param {import('postgres').TransactionSql} tx
 * @param {string} messageUuid
 * @param {(sp: import('postgres').TransactionSql) => Promise<T>} work
 * @returns {Promise<T | undefined>}
 */
async function guarded(tx, messageUuid, work) {
  try {
    // postgres.js types the result as UnwrapPromiseArray<T>, which is T for
    // anything but an array of promises.
    return /** @type {T} */ (await tx.savepoint(work));
  } catch (error) {
    logFailure(messageUuid, error);
    return undefined;
  }
}

/**
 * @param {string} messageUuid
 * @param {unknown} error
 */
function logFailure(messageUuid, error) {
  console.log(
    JSON.stringify({
      event: 'rule_actions_failed',
      message_id: messageUuid,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

/**
 * Takes back a forced push: the message's notification events go back to
 * honouring thread mutes and category notification settings.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} messageUuid
 */
async function unforcePush(tx, messageUuid) {
  await tx`
    UPDATE browser_notification_events SET force_notify = false
    WHERE message_id = ${messageUuid} AND force_notify
  `;
  await tx`
    UPDATE ntfy_notification_events SET force_notify = false
    WHERE message_id = ${messageUuid} AND force_notify
  `;
}

/**
 * The rule's stored IANA zone, or UTC when the runtime does not know it. The
 * stored name goes to SQL as written: Intl canonicalises some names to older
 * aliases (Asia/Kolkata to Asia/Calcutta) that the database's tzdata may not
 * have. UTC offsets such as '+05:30' are refused because Postgres reads them
 * POSIX-style, with the sign reversed.
 * @param {string} value
 * @returns {string}
 */
function ruleTimeZone(value) {
  return validInvitationTimeZone(value) && !/^[+-]/.test(value) ? value : 'UTC';
}

/**
 * Marks the message's notification events to get through thread mutes and
 * category notification settings, creating them if the insert trigger skipped
 * them (a muted thread). Never for sent, archived, deleted or snoozed mail;
 * the notification queries still drop spam and blocked senders. A newly
 * created browser event gets the realtime ping the trigger would have sent,
 * and a failing ping never fails the transaction.
 *
 * After classification (enriching) a missing browser event on an unmuted
 * thread is not recreated: the trigger made one, and the browser acking it
 * deletes it, so the owner has already been notified. Recreating it would
 * notify them about the same mail twice.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 * @param {boolean} enriching
 */
async function forcePush(tx, userId, messageUuid, enriching) {
  if (enriching) {
    const [message] = await tx`
      SELECT COALESCE(t.is_muted, false) AS muted
      FROM messages m
      LEFT JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
      WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
        AND NOT m.is_sent AND NOT m.is_archived AND NOT m.is_deleted
        AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
    `;
    if (!message) return;
    if (!message.muted) {
      await tx`
        UPDATE browser_notification_events SET force_notify = true
        WHERE message_id = ${messageUuid} AND NOT force_notify
      `;
      await tx`
        UPDATE ntfy_notification_events SET force_notify = true
        WHERE message_id = ${messageUuid} AND NOT force_notify
      `;
      return;
    }
  }
  const [event] = await tx`
    INSERT INTO browser_notification_events (user_id, message_id, force_notify)
    SELECT m.user_id, m.id, true FROM messages m
    WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
      AND NOT m.is_sent AND NOT m.is_archived AND NOT m.is_deleted
      AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
    ON CONFLICT (message_id) DO UPDATE SET force_notify = true
    RETURNING event_id, (xmax = 0) AS inserted
  `;
  if (!event) return;
  await tx`
    INSERT INTO ntfy_notification_events (user_id, message_id, force_notify)
    SELECT ${userId}, ${messageUuid}, true
    WHERE EXISTS (SELECT 1 FROM ntfy_subscriptions WHERE user_id = ${userId} AND enabled)
    ON CONFLICT (message_id) DO UPDATE SET force_notify = true
  `;
  if (!event.inserted) return;
  // A DO block takes no parameters, so the ids travel as transaction-local
  // settings.
  await tx`
    SELECT set_config('cookie.rule_push_event', ${event.event_id}::text, true),
           set_config('cookie.rule_push_user', ${userId}::text, true)
  `;
  await tx`
    DO $$
    BEGIN
      PERFORM realtime.send(
        jsonb_build_object('op', 'INSERT', 'event_id',
          current_setting('cookie.rule_push_event')::uuid),
        'inbox-changed', 'inbox:' || current_setting('cookie.rule_push_user'), true
      );
    EXCEPTION WHEN OTHERS THEN NULL;
    END
    $$
  `;
}
