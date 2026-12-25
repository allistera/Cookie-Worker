import {
  claimInboundAiRequest,
  InboundAiQuotaExceeded,
  returnInboundAiRequest,
} from './inboundAiQuota.js';
import { ResponsesApiError } from '../../../shared/openai.js';
import { ensurePaperTrailLabel } from '../../../shared/paperTrailLabel.js';
import { retryWithBackoff } from '../../../shared/retry.js';
import { ensureSpamLabel } from '../../../shared/spamLabel.js';
import { mergeRulePlans } from '../../../shared/ruleActions.js';
import { applyRulePlan, loadRuleActions, releaseHeldTasks } from './ruleActions.js';

import {
  AI_MODEL,
  classifyEmail,
  confidentRuleMatch,
  EXPIRY_TYPES,
  MATCH_THRESHOLD,
} from '../../../shared/emailClassification.js';
export { AI_MODEL };

export const PROMPT_VERSION = 'email-enrichment-v8';
export const SPAM_THRESHOLD = 0.98;
const REVIEW_THRESHOLD = 0.8;
// Email Expiry deletes what it is told is short-lived, and Cookie has no Trash
// to restore from, so an unsure type is stored as none.
const EXPIRY_THRESHOLD = 0.9;
const AI_ATTEMPTS = 3;
const AI_RETRY_BASE_DELAY_MS = 500;
// Failed enrichments the recovery sweep retries before leaving the row
// failed for good. Each run spends a slot of the shared inbound AI budget, so
// a message that always fails must not keep starving new mail. The first run
// and the retry queue (aiRetryQueue.js) can use three within minutes of
// arrival; the other two are the sweep's.
export const MAX_ENRICHMENT_ATTEMPTS = 5;

// OpenAI's code for a request from a country it does not serve. What it
// judges is not where the Worker runs: every occurrence of COOKIE-WEB-1C was
// an email handed over by a mail server in Hong Kong or mainland China, one
// of them while the Worker ran in Amsterdam, where every other call that
// month was accepted. The refusal therefore lasts as long as the email
// invocation does, and the retry queue and recovery cron, which no sender
// triggers, get through.
const BLOCKED_REGION_CODE = 'unsupported_country_region_territory';

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isBlockedRegionError(error) {
  return (
    error instanceof ResponsesApiError && error.status === 403 && error.code === BLOCKED_REGION_CODE
  );
}

/**
 * Rate limits and upstream outages clear on their own, so they are worth a
 * second and third attempt inside the same enrichment run. A rejected request
 * (bad key, bad payload) would only fail again, and so would a blocked
 * region: every attempt in the run is judged by the same sender.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransientOpenAiError(error) {
  if (error instanceof ResponsesApiError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return error instanceof TypeError || (error instanceof Error && error.name === 'AbortError');
}

/**
 * OpenAI turning away every request, whatever the message: a bad key, no credit
 * or too many requests, or an outage. It must not count against the message, or
 * mail that arrives meanwhile is never classified and never reaches the inbox
 * (Sentry COOKIE-WEB-22).
 *
 * @param {unknown} error
 */
function isOpenAiUnavailable(error) {
  return (
    error instanceof ResponsesApiError &&
    (error.status === 401 || error.status === 429 || error.status >= 500)
  );
}

/**
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
function withAiRetry(operation) {
  return retryWithBackoff(operation, {
    attempts: AI_ATTEMPTS,
    baseDelayMs: AI_RETRY_BASE_DELAY_MS,
    isRetryable: isTransientOpenAiError,
  });
}

/**
 * The expiry type to store, or null when the model gave none, was not sure, or
 * gave something outside the schema.
 *
 * @param {any} expiry
 * @returns {string | null}
 */
function confidentExpiryType(expiry) {
  const { type, confidence } = expiry ?? {};
  return EXPIRY_TYPES.includes(type) && confidence >= EXPIRY_THRESHOLD && confidence <= 1
    ? type
    : null;
}

/**
 * @typedef {{id: string, prompt: string}} AiRule
 */

/**
 * `changed` is true only when this run wrote a classification, so the caller
 * re-syncs search only when an indexed field (labels, spam verdict) may have
 * moved.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} record
 * @param {string} messageUuid
 * @param {string} apiKey
 * @param {string} [model]
 */
export async function enrichMessage(sql, record, messageUuid, apiKey, model = AI_MODEL) {
  const [labelRows, categoryRows, aiRuleRows, stateRows, importanceRows] = await Promise.all([
    sql`
      SELECT l.id, l.name, l.description
      FROM labels l
      JOIN messages m ON m.user_id = l.user_id
      WHERE m.id = ${messageUuid} AND l.kind = 'user' AND l.auto_apply
      ORDER BY l.name
    `,
    sql`
      SELECT c.id, c.name, c.description
      FROM email_categories c
      JOIN messages m ON m.user_id = c.user_id
      WHERE m.id = ${messageUuid}
      ORDER BY c.name
    `,
    // Prompt-defined rules ride along with label auto-tagging in the same
    // model call; conditions rules were already applied when the message was
    // stored (rules.js). Their actions load once the matches are known.
    sql`
      SELECT r.id, r.prompt
      FROM label_rules r
      JOIN messages m ON m.user_id = r.user_id
      WHERE m.id = ${messageUuid} AND r.enabled AND r.kind = 'ai'
      ORDER BY r.created_at
    `,
    sql`
      SELECT ai.status, ai.spam_verdict, ai.provider, m.user_id
      FROM messages m
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.id = ${messageUuid}
    `,
    // The owner marked this sender "Not important" from the reader
    // (cookie-web-messages markNotImportant).
    sql`
      SELECT EXISTS (
        SELECT 1 FROM sender_importance_feedback f
        JOIN messages m ON m.user_id = f.user_id
        WHERE m.id = ${messageUuid} AND f.address = lower(btrim(m.from_address))
      ) AS not_important
    `,
  ]);
  const notImportantSender = Boolean(importanceRows[0]?.not_important);
  const labels = labelRows.map((label) => ({
    id: String(label.id),
    name: String(label.name),
    description: typeof label.description === 'string' ? label.description : null,
  }));
  const categories = categoryRows
    .map((category) => ({
      id: String(category.id),
      name: String(category.name),
      description: typeof category.description === 'string' ? category.description : null,
    }))
    // A sender marked not important is never filed under a category named
    // Important (the name Cookie-Web's Important tab keys on); the model
    // picks the best of the rest instead.
    .filter(
      (category) => !notImportantSender || category.name.trim().toLowerCase() !== 'important',
    );
  /** @type {AiRule[]} */
  const aiRules = aiRuleRows
    .filter((rule) => typeof rule.prompt === 'string' && rule.prompt.trim())
    .map((rule) => ({ id: String(rule.id), prompt: String(rule.prompt) }));
  const state = stateRows[0] ?? {};
  let verdict = state.spam_verdict || 'inbox';
  let selectedLabels = 0;
  let matchedRules = 0;

  // Classification already ran for this message; there is nothing left for
  // this Worker to enrich (Meilisearch generates the message's embedding
  // itself once the message is indexed, so this function never re-runs for
  // that reason).
  if (state.status === 'completed' || state.provider === 'user') {
    // The owner ruled on spam before classification ran, so the tasks that
    // conditions rules held at storage time go by their verdict.
    if (state.provider === 'user') {
      await sql
        .begin((tx) => releaseHeldTasks(tx, messageUuid, verdict))
        .catch((/** @type {unknown} */ error) => {
          console.log(
            JSON.stringify({
              event: 'rule_actions_failed',
              message_id: messageUuid,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        });
    }
    return { verdict, selectedLabels, matchedRules, changed: false };
  }

  try {
    // One budget slot per enrichment run: transient retries below are part of
    // the same run and must not spend extra slots.
    await claimInboundAiRequest(sql, state.user_id);
    const classification = await withAiRetry(() =>
      classifyEmail(record, labels, apiKey, model, aiRules, categories),
    );
    const allowed = new Map(labels.map((label) => [label.id, label]));
    const selected = classification.labels.filter(
      (label) => allowed.has(label.id) && label.confidence >= MATCH_THRESHOLD,
    );
    // ...and never rated high priority, which would put it in Important too.
    const priority =
      notImportantSender && classification.priority === 'high' ? 'normal' : classification.priority;
    const allowedCategoryIds = new Set(categories.map((category) => category.id));
    const selectedCategoryId = allowedCategoryIds.has(classification.category_id)
      ? classification.category_id
      : null;
    // Delivery can still store the other enrichment fields if the rules
    // array is missing. A simulator cannot report a result in that case.
    /** @type {Map<string, number>} */
    const confidences = new Map();
    for (const match of Array.isArray(classification.rules) ? classification.rules : []) {
      if (confidentRuleMatch(match.confidence)) confidences.set(match.id, match.confidence);
    }
    // In creation order, the order conditions rules apply in, so the later
    // rule's scalar actions win the same way.
    const matched = aiRules
      .filter((rule) => confidences.has(rule.id))
      .map((rule) => ({ ...rule, confidence: /** @type {number} */ (confidences.get(rule.id)) }));
    const score = Math.max(0, Math.min(1, classification.spam_score));
    verdict =
      classification.spam_verdict === 'spam'
        ? score >= SPAM_THRESHOLD
          ? 'spam'
          : score >= REVIEW_THRESHOLD
            ? 'review'
            : 'inbox'
        : 'inbox';
    // Spam is never filed as a record, whatever it claims to be.
    const paperTrail = classification.paper_trail && verdict !== 'spam';
    // Nor does a record, or spam, which has its own retention, ever expire.
    const expiryType =
      paperTrail || verdict === 'spam' ? null : confidentExpiryType(classification.expiry);
    selectedLabels = selected.length;
    matchedRules = matched.length;

    let superseded = false;
    /** @type {string | null} */
    let completedVerdict = null;
    await sql.begin(async (tx) => {
      // A user report or "Not spam" from the reader (cookie-web-messages
      // stamps the row provider = 'user') can commit while classification is
      // in flight. Lock the row first: either that verdict is already there
      // and this classification stands down entirely — labels included, so
      // a cleared Spam pill cannot come back — or the user's transaction
      // queues behind this one and has the last word.
      const [current] = await tx`
        SELECT provider, status, spam_verdict
        FROM message_ai WHERE message_id = ${messageUuid} FOR UPDATE
      `;
      if (current?.provider === 'user') {
        superseded = true;
        await releaseHeldTasks(tx, messageUuid, current.spam_verdict || 'inbox');
        return;
      }
      // An overlapping run (the inline one outlasting the recovery sweep's
      // two-minute lease, or the other way round) already committed while
      // this one waited on the lock. Its writes stand: repeating them would
      // create every AI-rule task a second time, since task_items has no key
      // to dedupe on.
      if (current?.status === 'completed') {
        completedVerdict = current.spam_verdict || 'inbox';
        return;
      }
      await tx`DELETE FROM message_labels WHERE message_id = ${messageUuid} AND source = 'ai'`;
      if (selected.length > 0) {
        const labelRows = selected.map((label) => ({
          label_id: label.id,
          confidence: label.confidence,
        }));
        // sql.json, never a pre-stringified string: postgres.js would store that
        // as a JSON string scalar rather than the array itself.
        await tx`
          INSERT INTO message_labels (message_id, label_id, source, confidence, model, prompt_version)
          SELECT ${messageUuid}, row.label_id, 'ai', row.confidence, ${model}, ${PROMPT_VERSION}
          FROM json_to_recordset(${tx.json(labelRows)}::json)
            AS row(label_id uuid, confidence numeric)
          ON CONFLICT (message_id, label_id) DO NOTHING
        `;
      }
      if (matched.length > 0)
        await applyAiRules(tx, state.user_id, messageUuid, matched, verdict, model);
      if (selectedCategoryId) {
        // Realtime can let the owner choose a category before enrichment
        // finishes. Only fill an empty category so their explicit choice has
        // the final say without needing a second provenance column. A
        // matching AI rule's category went in first, so it beats this pick.
        await tx`
          UPDATE messages
          SET category_id = ${selectedCategoryId}
          WHERE id = ${messageUuid} AND category_id IS NULL
        `;
      }
      if (paperTrail) {
        // The system label is the whole of Paper Trail membership: Cookie-Web
        // lists it as a label folder, and the message stays in the inbox.
        const paperTrailLabelId = await ensurePaperTrailLabel(tx, messageUuid);
        if (paperTrailLabelId) {
          await tx`
            INSERT INTO message_labels (message_id, label_id, source, model, prompt_version)
            VALUES (${messageUuid}, ${paperTrailLabelId}, 'ai', ${model}, ${PROMPT_VERSION})
            ON CONFLICT (message_id, label_id) DO NOTHING
          `;
        }
      }
      if (verdict === 'spam') {
        const spamLabelId = await ensureSpamLabel(tx, messageUuid);
        if (spamLabelId) {
          await tx`
            INSERT INTO message_labels (message_id, label_id, source, confidence, model, prompt_version)
            VALUES (${messageUuid}, ${spamLabelId}, 'ai', ${score}, ${model}, ${PROMPT_VERSION})
            ON CONFLICT (message_id, label_id) DO NOTHING
          `;
        }
      }
      await tx`
        INSERT INTO message_ai (
          message_id, status, spam_verdict, spam_score, spam_reason, preview,
          priority, provider, model, prompt_version, processed_at, updated_at, expiry_type
        ) VALUES (
          ${messageUuid}, 'completed', ${verdict}, ${score}, ${classification.spam_reason},
          ${classification.preview}, ${priority}, 'openai', ${model},
          ${PROMPT_VERSION}, now(), now(), ${expiryType}
        )
        ON CONFLICT (message_id) DO UPDATE SET
          status = 'completed', spam_verdict = EXCLUDED.spam_verdict,
          spam_score = EXCLUDED.spam_score, spam_reason = EXCLUDED.spam_reason,
          preview = EXCLUDED.preview, priority = EXCLUDED.priority,
          provider = EXCLUDED.provider, model = EXCLUDED.model,
          prompt_version = EXCLUDED.prompt_version, error_code = NULL,
          expiry_type = EXCLUDED.expiry_type,
          processed_at = now(), updated_at = now()
        -- A user who reported (or cleared) spam from the reader while this
        -- classification was in flight has the final say: cookie-web-messages
        -- stamps that row provider = 'user', and it is never overwritten.
        WHERE message_ai.provider IS DISTINCT FROM 'user'
      `;
      // Classification changes two indexed fields — the message's labels and,
      // through spam_verdict, is_spam. Mark the row drifted inside the same
      // transaction so the state and the "needs reindexing" flag can never
      // disagree. The caller syncs immediately afterwards and clears this;
      // if that sync fails, the row stays NULL and the cron sweep repairs it.
      // Without the mark a failed post-classification sync would strand the
      // message in the index as unlabelled and not-spam, permanently.
      await tx`UPDATE messages SET search_indexed_at = NULL WHERE id = ${messageUuid}`;
      await releaseHeldTasks(tx, messageUuid, verdict);
    });
    if (completedVerdict !== null) {
      console.log(
        JSON.stringify({ event: 'ai_enrichment_already_completed', message_id: record.messageId }),
      );
      return { verdict: completedVerdict, selectedLabels: 0, matchedRules: 0, changed: false };
    }
    if (superseded) {
      console.log(
        JSON.stringify({ event: 'ai_enrichment_superseded', message_id: record.messageId }),
      );
      return {
        verdict: state.spam_verdict || 'inbox',
        selectedLabels: 0,
        matchedRules: 0,
        changed: false,
      };
    }
    console.log(
      JSON.stringify({
        event: 'ai_enriched',
        message_id: record.messageId,
        verdict,
        matched_rules: matchedRules,
        paper_trail: paperTrail,
      }),
    );

    return { verdict, selectedLabels, matchedRules, changed: true };
  } catch (error) {
    if (error instanceof InboundAiQuotaExceeded) {
      return { verdict, selectedLabels, matchedRules, changed: false, deferred: true };
    }
    // Same guard as the success path: a user's verdict is complete and must
    // not be flipped to 'failed', or the recovery sweep would retry it on
    // every tick for nothing. Nor may a run that overlaps one which has already
    // completed: that would hide sorted mail and sort it, tasks included, again.
    // Counting the failure lets the sweep stop after
    // MAX_ENRICHMENT_ATTEMPTS.
    const turnedAway = isOpenAiUnavailable(error);
    if (turnedAway) await returnInboundAiRequest(sql, state.user_id).catch(() => undefined);
    const counted = turnedAway ? 0 : 1;
    await sql`
      INSERT INTO message_ai (
        message_id, status, provider, model, prompt_version, error_code,
        enrichment_attempts, updated_at
      )
      VALUES (${messageUuid}, 'failed', 'openai', ${model}, ${PROMPT_VERSION}, 'enrichment_failed', ${counted}, now())
      ON CONFLICT (message_id) DO UPDATE SET
        status = 'failed', error_code = 'enrichment_failed',
        enrichment_attempts = message_ai.enrichment_attempts + EXCLUDED.enrichment_attempts, updated_at = now()
      WHERE message_ai.provider IS DISTINCT FROM 'user' AND message_ai.status <> 'completed'
    `.catch(() => undefined);
    throw error;
  }
}

/**
 * Matched AI rules act like their conditions counterparts (rules.js) through
 * the same plan, except their labels are source = 'ai' (they came from the
 * model and are rebuilt with the other AI labels) and carry the rule and its
 * match confidence as provenance. Spam gets no task or push. Mail already done gets
 * no snooze or push.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} messageUuid
 * @param {(AiRule & {confidence: number})[]} matched
 * @param {string} verdict
 * @param {string} model
 */
async function applyAiRules(tx, userId, messageUuid, matched, verdict, model) {
  const loaded = await loadRuleActions(
    tx,
    matched.map((rule) => rule.id),
  );
  const plan = mergeRulePlans(
    matched.map((rule) => ({ id: rule.id, actions: loaded.get(rule.id)?.actions ?? [] })),
  );
  const [message] = await tx`
    SELECT is_archived FROM messages WHERE id = ${messageUuid} AND user_id = ${userId} FOR UPDATE
  `;
  if (message?.is_archived) {
    plan.snoozeDays = null;
    plan.snoozeRuleId = null;
    plan.push = false;
  }
  // Spam gets no task and no push: the notification queries refuse spam
  // anyway, but a forced event would still send the realtime ping.
  if (verdict === 'spam') {
    plan.tasks = [];
    plan.push = false;
  }
  const confidences = new Map(matched.map((rule) => [rule.id, rule.confidence]));
  for (const { labelId, ruleId } of plan.labels) {
    await tx`
      INSERT INTO message_labels (message_id, label_id, source, confidence, model, prompt_version, rule_id)
      SELECT ${messageUuid}, l.id, 'ai', ${confidences.get(ruleId) ?? null}, ${model}, ${PROMPT_VERSION}, ${ruleId}
      FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId}
      ON CONFLICT (message_id, label_id) DO NOTHING
    `;
  }
  /** @type {Map<string, string>} */
  const ruleTimeZones = new Map([...loaded].map(([id, rule]) => [id, rule.timeZone]));
  await applyRulePlan(
    tx,
    {
      userId,
      messageUuid,
      timeZone: (plan.snoozeRuleId && ruleTimeZones.get(plan.snoozeRuleId)) || 'UTC',
      ruleTimeZones,
      phase: 'enrich',
    },
    { ...plan, labels: [] },
  );
}
