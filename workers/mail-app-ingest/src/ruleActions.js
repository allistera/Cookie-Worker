// Loads the actions of the mail rules that matched one email and applies the
// merged plan (shared/ruleActions.js) inside the caller's transaction. Shared by
// conditions rules at storage time (rules.js) and AI rules after
// classification (enrich.js), so the two paths cannot drift.

import { actionsFromLegacy } from '../../../shared/ruleActions.js';
import { validInvitationTimeZone } from '../../../shared/calendarInvitation.js';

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

/**
 * Applies a merged rule plan to one message.
 *
 * Tags and mark done run on any mail, as they always have. Every other action
 * runs only on mail that is screened in (screening_status = 'allowed') from a
 * sender the owner has not blocked, inside a savepoint, so a failing one is
 * logged and dropped while the message still stores. A stored time zone the
 * runtime does not know (renamed in tzdata, say) falls back to UTC. In the
 * store phase, tasks are held as rule_task_followups rows until the spam
 * verdict is known.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {{userId: string, messageUuid: string, timeZone: string, phase: 'store' | 'enrich'}} ctx
 * @param {import('../../../shared/ruleActions.js').RulePlan} plan
 * @returns {Promise<void>}
 */
export async function applyRulePlan(tx, ctx, plan) {
  const { userId, messageUuid } = ctx;
  const source = ctx.phase === 'store' ? 'rule' : 'ai';

  for (const { labelId, ruleId } of plan.labels) {
    await tx`
      INSERT INTO message_labels (message_id, label_id, source, rule_id)
      SELECT ${messageUuid}, l.id, ${source}, ${ruleId}
      FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId}
      ON CONFLICT (message_id, label_id) DO NOTHING
    `;
  }

  if (plan.done) {
    await tx`
      UPDATE messages
      SET is_archived = true, is_unread = false
      WHERE id = ${messageUuid} AND user_id = ${userId}
    `;
  }

  const changesMessage =
    plan.star || plan.categoryId !== null || plan.snoozeDays !== null || plan.expiryType !== null;
  const holdsTasks = ctx.phase === 'store' && plan.tasks.length > 0;
  if (!changesMessage && !holdsTasks && !plan.push) return;

  const [gate] = await tx`
    SELECT m.screening_status = 'allowed' AND NOT EXISTS (
             SELECT 1 FROM effective_sender_decision(m.user_id, m.from_address) sender
             WHERE sender.decision = 'blocked'
           ) AS eligible
    FROM messages m
    WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
  `;
  if (!gate?.eligible) return;

  // The new actions run in a savepoint: one that fails (a time zone this
  // database's tzdata lacks, a broken notification table) loses only these
  // actions, never the message the storage transaction is writing.
  try {
    await tx.savepoint(async (sp) => {
      if (changesMessage) {
        const timeZone = ruleTimeZone(ctx.timeZone);
        // Snooze wakes at 08:00 local time, the given number of days after the
        // local date the mail arrived on. Mail already done is not snoozed.
        await sp`
          UPDATE messages m
          SET is_starred = m.is_starred OR ${plan.star},
              category_id = COALESCE(
                (SELECT c.id FROM email_categories c
                 WHERE c.id = ${plan.categoryId}::uuid AND c.user_id = ${userId}),
                m.category_id
              ),
              scheduled_for = CASE
                WHEN ${plan.snoozeDays}::int IS NULL OR m.is_archived THEN m.scheduled_for
                ELSE ((COALESCE(m.released_at, m.created_at) AT TIME ZONE ${timeZone})::date
                      + ${plan.snoozeDays}::int + time '08:00') AT TIME ZONE ${timeZone}
              END,
              rule_expiry_type = COALESCE(${plan.expiryType}::text, m.rule_expiry_type)
          WHERE m.id = ${messageUuid} AND m.user_id = ${userId}
        `;
      }

      if (holdsTasks) {
        for (const task of plan.tasks) {
          await sp`
            INSERT INTO rule_task_followups (user_id, message_id, action_id)
            VALUES (${userId}, ${messageUuid}, ${task.actionId})
            ON CONFLICT (message_id, action_id) DO NOTHING
          `;
        }
      }

      if (plan.push) await forcePush(sp, userId, messageUuid);
    });
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'rule_actions_failed',
        message_id: messageUuid,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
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
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 */
async function forcePush(tx, userId, messageUuid) {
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
