import { createTimings } from '../../../shared/performance.js';
// Ported from Cookie-Web's api/messages.js. Behaviorally identical (same
// queries, same validation, same response shapes/status codes) — only the
// (req, res) mutation style becomes returning a Response, and external
// dependencies (Blob signed URLs, the SSRF-safe unsubscribe POST, email sending)
// are passed in rather than pulled from a services object, so each handler
// stays a plain, testable function.

import { smartSnooze } from './smartSnooze.js';
import { bindingSender } from '../../../shared/emailSender.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { isCalendarAttachment } from './calendarAttachment.js';
import { invitationView, syncInvitation } from './invitations.js';
import { isSafeUnsubscribeUrl, parseListUnsubscribe } from './unsubscribe.js';
import { recordUnsubscribe } from './subscriptions.js';
import { fetchMessageAttachments } from './attachments.js';
import {
  mutateMessageLabel,
  setMessageCategory,
  updateMessageLabelBatch,
  updateMessageLabels,
} from './messageLabels.js';
import { isTransientDbError } from '../../../shared/transient-db.js';
import { validId, validTimestamp } from '../../../shared/pagination.js';
import { ensureSpamLabel } from '../../../shared/spamLabel.js';

// Unsubscribe actions can perform outbound POSTs or send email, so cap the
// rate per user to prevent abuse of provider quotas.
const UNSUBSCRIBE_RATE_LIMIT = { limit: 10, windowMs: 60_000 };
// Arrival times leave the Worker, and come back in read_thread, with the
// microseconds Postgres keeps: rounded to milliseconds, the newest message
// read would compare as later than its own read mark and stay new.
const ARRIVAL_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
const ARRIVAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * GET /messages?id=<uuid> — the full body of a single message owned by the
 * authenticated user, fetched on demand when the reader opens (body_html is
 * deliberately excluded from the /messages list payload as it can be large
 * and untrusted). A thread summary is returned only when it includes the
 * newest live message, so the reader never restores stale generated text.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} id
 * @param {string} userId
 */
export function fetchOwnedMessageBody(sql, id, userId) {
  return sql`
    SELECT m.id, m.thread_id, m.subject, m.body_html, m.body_text, m.headers, m.screening_status,
           CASE WHEN t.ai_summary_message_id = latest.id
                THEN t.ai_summary ELSE NULL END AS thread_summary,
           latest.id AS thread_latest_message_id,
           t.is_muted AS thread_muted,
           -- Email Expiry: the notice shows the date the sweep will use.
           ai.expiry_type, message_expires_at(m.id) AS expires_at,
           to_char(t.read_through_at AT TIME ZONE 'UTC', ${ARRIVAL_FORMAT}) AS thread_read_through,
           COALESCE((
             SELECT json_agg(
               json_build_object(
                 'id', thread_row.id,
                 'from_name', thread_row.from_name,
                 'from_address', thread_row.from_address,
                 'snippet', thread_row.snippet,
                 'sent_at', thread_row.sent_at,
                 'received_at', thread_row.received_at,
                 'is_sent', thread_row.is_sent
               ) ORDER BY thread_row.sort_at ASC
             )
             FROM (
               SELECT older.id, older.from_name, older.from_address, older.snippet,
                      to_char(older.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at,
                      to_char(COALESCE(older.released_at, older.created_at) AT TIME ZONE 'UTC',
                              ${ARRIVAL_FORMAT}) AS received_at,
                      older.is_sent, older.sent_at AS sort_at
               FROM messages older
               WHERE older.thread_id = m.thread_id AND older.user_id = m.user_id
                 AND NOT older.is_deleted AND older.screening_status = 'allowed'
               -- Keep the newest messages of a long thread, and before them
               -- what arrived since it was read: a late reply can carry an
               -- older date than everything kept. json_agg puts them back in
               -- reading order.
               ORDER BY COALESCE(
                          COALESCE(older.released_at, older.created_at) > t.read_through_at, false
                        ) DESC,
                        older.sent_at DESC
               LIMIT ${MAX_THREAD_MESSAGES}
             ) thread_row
           ), '[]'::json) AS thread,
           COALESCE((
             SELECT json_agg(
               json_build_object(
                 'id', a.id,
                 'filename', a.filename,
                 'content_type', a.content_type,
                 'size_bytes', a.size_bytes,
                 'blob_url', a.blob_url,
                 'downloadable', a.blob_url IS NOT NULL
               ) ORDER BY a.filename
             )
             FROM attachments a
             WHERE a.message_id = m.id
           ), '[]'::json) AS attachments
    FROM messages m
    JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN LATERAL (
      SELECT newest.id
      FROM messages newest
      WHERE newest.thread_id = m.thread_id AND newest.user_id = m.user_id
        AND NOT newest.is_deleted
      ORDER BY newest.sent_at DESC, newest.id DESC
      LIMIT 1
    ) latest ON true
    WHERE m.id = ${id} AND m.user_id = ${userId} AND NOT m.is_deleted
  `;
}

const MAX_THREAD_MESSAGES = 50;

/**
 * GET /messages/expiry?id=<uuid> — whether and when Email Expiry will delete
 * the message. The reader asks each time it shows a message it already holds:
 * the date moves or goes with a reply, a note, a star or a change of
 * settings, and is unknown until the message has been classified.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 */
export async function getMessageExpiry(sql, userId, id) {
  if (!id || !validId(id)) {
    return Response.json({ error: 'A valid message id is required' }, { status: 400 });
  }
  const [row] = await sql`
    SELECT ai.expiry_type, message_expires_at(m.id) AS expires_at
    FROM messages m
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.id = ${id} AND m.user_id = ${userId} AND NOT m.is_deleted
  `;
  if (!row) return Response.json({ error: 'Message not found' }, { status: 404 });
  return Response.json({ expiry_type: row.expiry_type, expires_at: row.expires_at });
}

/**
 * @typedef {{
 *   readBlob?: (url: string) => Promise<{stream: ReadableStream<Uint8Array> | null} | null>,
 *   deferCalendar?: boolean,
 * }} CalendarInviteDeps
 */

/**
 * 404 for a message that is not the caller's (or does not exist), 400 for a
 * malformed id.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 * @param {CalendarInviteDeps} [deps]
 */
export async function getMessage(sql, userId, id, deps = {}) {
  if (!id || !validId(id)) {
    return Response.json({ error: 'A valid message id is required' }, { status: 400 });
  }

  const timing = createTimings();
  const rows = await timing.run('body', () => fetchOwnedMessageBody(sql, id, userId));
  if (rows.length === 0) {
    return Response.json({ error: 'Message not found' }, { status: 404 });
  }
  // Never return the raw sender-controlled headers to the client; expose only
  // the parsed, safe unsubscribe summary.
  const { headers, thread_id, thread, attachments, ...rest } = rows[0];
  const calendar_invite =
    deps.deferCalendar || !attachments.some(isCalendarAttachment)
      ? null
      : await timing.run('invite', async () => {
          const { extractCalendarInvite } = await import('./calendarInvite.js');
          return extractCalendarInvite(attachments, deps.readBlob);
        });
  return timing.response(
    Response.json({
      ...rest,
      thread_id,
      unsubscribe: parseListUnsubscribe(headers),
      thread,
      calendar_invite,
      ...(deps.deferCalendar
        ? { calendar_invite_pending: attachments.some(isCalendarAttachment) }
        : {}),
      attachments: attachments.map(({ blob_url: _blobUrl, ...attachment }) => attachment),
    }),
  );
}

/**
 * Invitation metadata is optional reader enrichment. Check ownership before
 * touching attachments; this endpoint never loads the message's large body.
 *
 * `calendar_invite` is the event "Add to calendar" offers. When the
 * attachment is an invitation to the person (an iTIP REQUEST or CANCEL),
 * `calendar_invitation` also reports where that invitation stands: reading
 * the message is what records its revision (invitations.js).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 * @param {CalendarInviteDeps & {sender?: string | null}} [deps] `sender` is
 *   the address Cookie sends as, the only guest it can answer for.
 */
export async function getCalendarInvite(sql, userId, id, deps = {}) {
  if (!id || !validId(id))
    return Response.json({ error: 'A valid message id is required' }, { status: 400 });
  const [owned] = await sql`
    SELECT m.id, m.envelope_to, u.email AS owner_email
    FROM messages m
    JOIN users u ON u.id = m.user_id
    WHERE m.id = ${id} AND m.user_id = ${userId} AND NOT m.is_deleted
  `;
  if (!owned) return Response.json({ error: 'Message not found' }, { status: 404 });
  const timing = createTimings();
  const attachments = await timing.run('attachments', () => fetchMessageAttachments(sql, id));
  const { invite, invitation } = attachments.some(isCalendarAttachment)
    ? await timing.run('invite', async () => {
        const { extractCalendarDetails } = await import('./calendarInvite.js');
        return extractCalendarDetails(attachments, deps.readBlob);
      })
    : { invite: null, invitation: null };
  /** @type {ReturnType<typeof invitationView> | null} */
  let calendar_invitation = null;
  if (invitation) {
    const sender = deps.sender ?? null;
    try {
      const synced = await timing.run('invitation', () =>
        syncInvitation(
          sql,
          { id, userId, ownerEmail: owned.owner_email, envelopeTo: owned.envelope_to },
          invitation,
          sender,
        ),
      );
      if (synced) calendar_invitation = invitationView(synced, sender);
    } catch (error) {
      // A dropped connection is the worker's to retry. Anything else (the
      // table not migrated yet, say) leaves the reader its plain event offer.
      if (isTransientDbError(error)) throw error;
      console.log(
        JSON.stringify({
          event: 'calendar_invitation_sync_failed',
          code: /** @type {{code?: string}} */ (error)?.code ?? null,
        }),
      );
    }
  }
  return timing.response(Response.json({ calendar_invite: invite, calendar_invitation }));
}

/** @typedef {import('./messageLabels.js').ReindexDeps} ReindexDeps */

/**
 * @typedef {{
 *   requestPublicHttps: (url: string, options: {method?: string, headers?: Record<string,string>, body?: string, timeoutMs?: number}) => Promise<{status: number}>,
 *   email: SendEmail | undefined,
 *   emailFrom: string | undefined,
 *   aiUnsubscribe?: (target: {url: string, recipientEmail: string | null}) => Promise<{ok: boolean, reason?: string}>,
 * }} UnsubscribeDeps
 */

/**
 * First `to` address from messages.recipients ({"to": [{name, address}], ...}
 * jsonb, occasionally double-encoded as a string by old ingest rows) — the
 * one piece of user data the AI unsubscribe tier may type into a sender's
 * form. Returns null rather than guessing when the shape is unexpected.
 *
 * @param {any} recipients
 */
export function recipientAddress(recipients) {
  let value = recipients;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const first = value?.to?.[0];
  const address = typeof first === 'string' ? first : first?.address;
  if (typeof address !== 'string') return null;
  const trimmed = address.trim();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed) ? trimmed : null;
}

/**
 * POST /messages — { id, action: 'unsubscribe' } acts on a message owned by
 * the authenticated user. Parses the (untrusted) List-Unsubscribe headers
 * and, in preference order: performs a server-side, SSRF-guarded one-click
 * POST; sends a mailto unsubscribe through Cloudflare; drives the sender's
 * unsubscribe page with AI (only when the client opted in via allow_ai —
 * older clients keep the manual contract below); or returns a safe target
 * for the client to open manually. A confirmed unsubscribe is remembered
 * against the sender (subscriptions.js); nothing else is written.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 * @param {UnsubscribeDeps} deps
 * @param {boolean} [allowAi]
 */
async function unsubscribe(sql, userId, id, deps, allowAi = false) {
  const rows = await sql`
    SELECT m.headers, m.recipients, lower(btrim(m.from_address)) AS sender
    FROM messages m
    WHERE m.id = ${id} AND m.user_id = ${userId}
  `;
  if (rows.length === 0) {
    return Response.json({ error: 'Message not found' }, { status: 404 });
  }
  const unsubscribed = async (/** @type {'one-click' | 'mailto' | 'ai'} */ method) => {
    await recordUnsubscribe(sql, userId, rows[0].sender, method);
    return Response.json({ status: 'unsubscribed', method });
  };

  const parsed = parseListUnsubscribe(rows[0].headers);
  if (!parsed) {
    return Response.json({ error: 'Message has no unsubscribe information' }, { status: 422 });
  }
  const { oneClick, url, mailto } = parsed;

  // 1. RFC 8058 one-click: server-side POST to any SSRF-safe https URL. The
  // request boundary (requestPublicHttps) rejects non-https and private/
  // internal targets via DNS-over-HTTPS before connecting; the residual
  // DNS-rebinding window is accepted because the POST carries a fixed body
  // and only the status code is read back — the response never reaches the
  // client.
  if (oneClick && url && isSafeUnsubscribeUrl(url)) {
    const host = new URL(url).hostname.toLowerCase();
    try {
      const resp = await deps.requestPublicHttps(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
        timeoutMs: 10_000,
      });
      // A redirect is not followed, so it is not a confirmed unsubscribe.
      if (resp.status >= 200 && resp.status < 300) {
        return unsubscribed('one-click');
      }
      console.log(
        JSON.stringify({ event: 'one_click_unsubscribe_failed', host, status: resp.status }),
      );
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'one_click_unsubscribe_error',
          host,
          message: /** @type {Error} */ (error).message,
        }),
      );
    }
    // fall through to the fallbacks below on any failure/timeout — never 500.
  }

  // 2. mailto unsubscribe through Cloudflare (when configured).
  if (mailto && deps.email && deps.emailFrom) {
    try {
      await deps.email.send({
        from: bindingSender(deps.emailFrom),
        to: [mailto.address],
        subject: mailto.subject || 'unsubscribe',
        text: 'Please unsubscribe me from this mailing list.',
      });
      return unsubscribed('mailto');
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'mailto_unsubscribe_failed',
          message: /** @type {Error} */ (error).message,
        }),
      );
      // The send failed — try the link fallback, else 502.
      if (url && isSafeUnsubscribeUrl(url)) {
        return Response.json({ status: 'manual', method: 'link', url });
      }
      return Response.json({ error: 'Failed to unsubscribe' }, { status: 502 });
    }
  }

  // 3. AI-driven unsubscribe on the sender's page (when configured and the
  // client opted in), else a safe https link to open manually. The attempt
  // never throws; on failure the client shows a failed state rather than the
  // link, so the response still carries the url for clients that want it.
  if (url && isSafeUnsubscribeUrl(url)) {
    if (allowAi && deps.aiUnsubscribe) {
      const outcome = await deps.aiUnsubscribe({
        url,
        recipientEmail: recipientAddress(rows[0].recipients),
      });
      if (outcome?.ok) {
        return unsubscribed('ai');
      }
      return Response.json({ status: 'ai_failed', method: 'ai', url });
    }
    return Response.json({ status: 'manual', method: 'link', url });
  }

  // 4. mailto without an email binding: hand the client a mailto: URI to open.
  if (mailto) {
    const mailtoUri =
      'mailto:' +
      mailto.address +
      (mailto.subject ? '?subject=' + encodeURIComponent(mailto.subject) : '');
    return Response.json({ status: 'manual', method: 'mailto', mailto: mailtoUri });
  }

  // 5. Nothing safe/usable (e.g. only an unsafe URL).
  return Response.json({ error: 'No safe unsubscribe method is available' }, { status: 422 });
}

/**
 * Records how far the owner has read the message's conversation. `readThrough`
 * is the newest received_at the reader showed, so mail that arrived after it
 * was loaded stays new. The mark only moves forward: a second device or a late
 * request holding an older copy cannot bring read messages back.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 * @param {unknown} readThrough
 */
async function markThreadRead(sql, userId, id, readThrough) {
  if (
    typeof readThrough !== 'string' ||
    !ARRIVAL_TIME.test(readThrough) ||
    Number.isNaN(Date.parse(readThrough))
  ) {
    return Response.json({ error: 'A valid read_through is required' }, { status: 400 });
  }
  const [thread] = await sql`
    UPDATE threads t
    SET read_through_at = GREATEST(t.read_through_at, LEAST(${readThrough}::text::timestamptz, now()))
    FROM messages m
    WHERE m.id = ${id} AND m.user_id = ${userId} AND NOT m.is_deleted
      AND t.id = m.thread_id AND t.user_id = ${userId}
    RETURNING t.id, to_char(t.read_through_at AT TIME ZONE 'UTC', ${ARRIVAL_FORMAT}) AS read_through
  `;
  if (!thread) return Response.json({ error: 'Message not found' }, { status: 404 });
  return Response.json({ thread });
}

/**
 * POST /messages — unsubscribe, label/category edits, mute_thread/unmute_thread,
 * read_thread, or mark_not_important/undo_not_important.
 * Muting applies to the owned message's entire conversation and clears queued alerts.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {UnsubscribeDeps & ReindexDeps} deps
 */
export async function postMessage(sql, userId, body, deps) {
  const { action } = body ?? {};
  if (Array.isArray(body?.ids) && (action === 'add_label' || action === 'remove_label')) {
    return updateMessageLabelBatch(sql, userId, body.ids, action, body.label_id, deps);
  }
  const id = validId(body?.id) ? String(body.id) : null;
  if (!id) {
    return Response.json({ error: 'A valid id is required' }, { status: 400 });
  }

  if (action === 'mute_thread' || action === 'unmute_thread') {
    const muted = action === 'mute_thread';
    const thread = await sql.begin(async (tx) => {
      const [changed] = await tx`
        UPDATE threads t SET is_muted = ${muted}
        FROM messages m
        WHERE m.id = ${id} AND m.user_id = ${userId} AND NOT m.is_deleted
          AND t.id = m.thread_id AND t.user_id = ${userId}
        RETURNING t.id, t.is_muted
      `;
      if (changed && muted) {
        // Discard queued alerts so unmuting never replays muted replies.
        await tx`
          DELETE FROM browser_notification_events event
          USING messages m
          WHERE event.message_id = m.id AND m.thread_id = ${changed.id}
            AND event.user_id = ${userId} AND m.user_id = ${userId}
        `;
        await tx`
          DELETE FROM ntfy_notification_events event
          USING messages m
          WHERE event.message_id = m.id AND m.thread_id = ${changed.id}
            AND event.user_id = ${userId} AND m.user_id = ${userId}
            AND event.published_at IS NULL
        `;
      }
      return changed;
    });
    if (!thread) return Response.json({ error: 'Message not found' }, { status: 404 });
    return Response.json({ thread });
  }

  if (action === 'read_thread') {
    return markThreadRead(sql, userId, id, body.read_through);
  }

  if (action === 'add_label' || action === 'remove_label') {
    return mutateMessageLabel(sql, userId, id, action, body.label_id, deps);
  }

  if (action === 'update_labels') {
    return updateMessageLabels(sql, userId, id, body.add_label_ids, body.remove_label_ids, deps);
  }

  if (action === 'set_category') {
    return setMessageCategory(sql, userId, id, body.category_id);
  }

  if (action === 'mark_not_important') {
    return markNotImportant(sql, userId, id);
  }

  if (action === 'undo_not_important') {
    return undoNotImportant(sql, userId, id, body.previous);
  }

  if (action !== 'unsubscribe') {
    return Response.json({ error: 'A valid id and action are required' }, { status: 400 });
  }

  let allowed;
  try {
    allowed = await allowRequest(sql, userId, 'unsubscribe', UNSUBSCRIBE_RATE_LIMIT);
  } catch (error) {
    console.error('unsubscribe quota enforcement failed:', /** @type {Error} */ (error).message);
    return Response.json({ error: 'Unsubscribe is temporarily unavailable' }, { status: 503 });
  }
  if (!allowed) {
    return Response.json({ error: 'Too many unsubscribe actions, slow down' }, { status: 429 });
  }

  return unsubscribe(sql, userId, id, deps, body.allow_ai === true);
}

/**
 * "Not important" from the reader: remembers the sender so classification
 * (mail-app-ingest enrich.js) never rates their mail high priority or files it
 * under a category named Important, and takes this message out of Important
 * now by lowering a high priority to normal and clearing such a category.
 * Returns the previous values so the client can offer Undo.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} messageId
 */
async function markNotImportant(sql, userId, messageId) {
  const result = await sql.begin(async (tx) => {
    const [message] = await tx`
      SELECT lower(btrim(m.from_address)) AS address, m.category_id, ai.priority,
             -- Categories count as Important by name, as in Cookie-Web's tabs.
             COALESCE(lower(btrim(c.name)) = 'important', false) AS important_category
      FROM messages m
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      LEFT JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
      WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted AND NOT m.is_sent
      FOR UPDATE OF m
    `;
    if (!message) return null;
    if (message.address) {
      await tx`
        INSERT INTO sender_importance_feedback (user_id, address)
        VALUES (${userId}, ${message.address})
        ON CONFLICT (user_id, address) DO NOTHING
      `;
    }
    const lowered = message.priority === 'high';
    if (lowered) {
      await tx`
        UPDATE message_ai SET priority = 'normal', updated_at = now()
        WHERE message_id = ${messageId} AND priority = 'high'
      `;
    }
    if (message.important_category) {
      await tx`UPDATE messages SET category_id = NULL WHERE id = ${messageId}`;
    }
    return {
      sender: message.address || null,
      priority: lowered ? 'normal' : (message.priority ?? null),
      category_id: message.important_category ? null : (message.category_id ?? null),
      previous: { priority: message.priority ?? null, category_id: message.category_id ?? null },
    };
  });
  if (!result) return Response.json({ error: 'Message not found' }, { status: 404 });
  return Response.json(result);
}

/**
 * Undo for markNotImportant: forgets the sender and puts back the priority
 * and category it changed, unless something else has changed them since.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} messageId
 * @param {any} previous
 */
async function undoNotImportant(sql, userId, messageId, previous) {
  const priority = previous?.priority === 'high' ? 'high' : null;
  const categoryId = validId(previous?.category_id) ? String(previous.category_id) : null;
  const restored = await sql.begin(async (tx) => {
    const [message] = await tx`
      SELECT lower(btrim(m.from_address)) AS address
      FROM messages m
      WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
      FOR UPDATE OF m
    `;
    if (!message) return false;
    if (message.address) {
      await tx`
        DELETE FROM sender_importance_feedback
        WHERE user_id = ${userId} AND address = ${message.address}
      `;
    }
    if (priority) {
      await tx`
        UPDATE message_ai SET priority = 'high', updated_at = now()
        WHERE message_id = ${messageId} AND priority = 'normal'
      `;
    }
    if (categoryId) {
      await tx`
        UPDATE messages m SET category_id = ${categoryId}
        WHERE m.id = ${messageId} AND m.category_id IS NULL
          AND EXISTS (
            SELECT 1 FROM email_categories c WHERE c.id = ${categoryId} AND c.user_id = ${userId}
          )
      `;
    }
    return true;
  });
  if (!restored) return Response.json({ error: 'Message not found' }, { status: 404 });
  return Response.json({ restored: true });
}

/**
 * Records the user's own spam verdict for a message they own. The Spam
 * folder, the inbox unread badge, the daily digest and the search index all
 * read `message_ai.spam_verdict`, so a user report writes the same column the
 * AI classifier does instead of introducing a second flag. The row is
 * stamped `provider = 'user'` and `status = 'completed'`: enrichment no-ops
 * on completed rows and its upsert skips user-provided rows, so a later or
 * in-flight classification can never overturn what the user decided.
 *
 * The AI classifier also pins its spam to the system "Spam" label so the row
 * wears a pill; a user report applies the same label, and clearing the
 * report removes it again, so both kinds of spam look alike in the list.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} messageId
 * @param {boolean} isSpam
 */
async function applySpamVerdict(tx, messageId, isSpam) {
  const verdict = isSpam ? 'spam' : 'inbox';
  const reason = isSpam ? 'Reported as spam by the user' : 'Marked not spam by the user';
  await tx`
    INSERT INTO message_ai (
      message_id, status, spam_verdict, spam_score, spam_reason,
      provider, model, prompt_version, error_code, processed_at, updated_at
    ) VALUES (
      ${messageId}, 'completed', ${verdict}, NULL, ${reason},
      'user', NULL, 'user-report', NULL, now(), now()
    )
    ON CONFLICT (message_id) DO UPDATE SET
      status = 'completed', spam_verdict = EXCLUDED.spam_verdict,
      spam_score = NULL, spam_reason = EXCLUDED.spam_reason,
      provider = 'user', model = NULL, prompt_version = EXCLUDED.prompt_version,
      error_code = NULL, processed_at = now(), updated_at = now()
  `;
  if (isSpam) {
    const spamLabelId = await ensureSpamLabel(tx, messageId);
    if (spamLabelId) {
      await tx`
        INSERT INTO message_labels (message_id, label_id, source)
        VALUES (${messageId}, ${spamLabelId}, 'manual')
        ON CONFLICT (message_id, label_id) DO NOTHING
      `;
    }
  } else {
    await tx`
      DELETE FROM message_labels ml
      USING labels l
      WHERE ml.message_id = ${messageId}
        AND l.id = ml.label_id
        AND l.kind = 'system'
        AND l.name = 'Spam'
    `;
  }
}

/**
 * PATCH /messages — updates is_unread/is_starred/is_archived/is_deleted/
 * is_spam/is_kept and/or scheduled_for on a message owned by the authenticated
 * user. is_kept exempts the message from Email Expiry.
 * is_spam is the user's own verdict (see applySpamVerdict); it lives in
 * message_ai rather than on the messages row, so a request that carries it
 * runs as a transaction: the ownership-checked UPDATE first, then the verdict.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {ReindexDeps} [deps]
 */
export async function patchMessage(sql, userId, body, deps = {}) {
  if (Object.hasOwn(body ?? {}, 'smart_snooze'))
    return smartSnooze(sql, userId, body, deps.onMessageChanged);
  if (Array.isArray(body?.ids)) {
    const ids = [...new Set(body.ids.map(String))];
    const { is_unread, is_starred, is_archived, is_deleted } = body;
    const hasCategoryChange = Object.hasOwn(body, 'category_id');
    const hasScheduledChange = Object.hasOwn(body, 'scheduled_for');
    // null when unchanged, as on the single-message path below: the statement
    // casts this parameter to timestamptz, so postgres.js serializes it
    // through Date, and the '' that an absent field used to become threw
    // "Invalid time value" before the CASE could ignore it (COOKIE-WEB-1G).
    const scheduledFor =
      hasScheduledChange && body.scheduled_for !== null ? String(body.scheduled_for) : null;
    const scheduledForValid =
      !hasScheduledChange || scheduledFor === null || validTimestamp(scheduledFor);
    const hasSearchChange =
      [is_unread, is_starred, is_archived, is_deleted].some((value) => value !== undefined) ||
      hasScheduledChange;
    const categoryId =
      body.category_id === null
        ? null
        : validId(body.category_id)
          ? String(body.category_id)
          : undefined;
    const flags = [is_unread, is_starred, is_archived, is_deleted];
    if (
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => !validId(id)) ||
      (flags.every((value) => value === undefined) && !hasCategoryChange && !hasScheduledChange) ||
      flags.some((value) => value !== undefined && typeof value !== 'boolean') ||
      (hasCategoryChange && categoryId === undefined) ||
      body.is_spam !== undefined ||
      !scheduledForValid
    ) {
      return Response.json(
        { error: 'ids (max 100) and valid message changes are required' },
        { status: 400 },
      );
    }
    if (categoryId) {
      const [category] =
        await sql`SELECT id FROM email_categories WHERE id = ${categoryId} AND user_id = ${userId}`;
      if (!category) return Response.json({ error: 'Category not found' }, { status: 404 });
    }
    const rows = await sql`
      UPDATE messages m SET
        is_unread = COALESCE(${is_unread ?? null}::boolean, m.is_unread),
        is_starred = COALESCE(${is_starred ?? null}::boolean, m.is_starred),
        is_archived = COALESCE(${is_archived ?? null}::boolean, m.is_archived),
        is_deleted = COALESCE(${is_deleted ?? null}::boolean, m.is_deleted),
        category_id = CASE WHEN ${hasCategoryChange}::boolean THEN ${categoryId ?? null}::uuid ELSE m.category_id END,
        smart_snooze = CASE WHEN ${hasScheduledChange}::boolean THEN NULL ELSE m.smart_snooze END,
        scheduled_for = CASE WHEN ${hasScheduledChange}::boolean THEN ${scheduledFor}::timestamptz ELSE m.scheduled_for END,
        search_indexed_at = CASE WHEN ${hasSearchChange}::boolean THEN NULL ELSE m.search_indexed_at END
      WHERE m.user_id = ${userId} AND m.id = ANY(${ids}::uuid[])
        AND (NOT ${hasCategoryChange}::boolean OR NOT m.is_deleted OR ${is_deleted === false}::boolean)
      RETURNING m.id
    `;
    const changedIds = rows.map((row) => String(row.id));
    if (changedIds.length && hasSearchChange) deps.onMessagesChanged?.(changedIds);
    return Response.json({ updated: changedIds.length, ids: changedIds });
  }
  const { is_unread, is_starred, is_archived, is_deleted, is_spam, is_kept } = body ?? {};
  const flags = [is_unread, is_starred, is_archived, is_deleted, is_spam, is_kept];
  const id = validId(body?.id) ? String(body.id) : null;
  const flagsValid = flags.every((f) => f === undefined || f === true || f === false);
  const hasScheduledChange = Object.hasOwn(body ?? {}, 'scheduled_for');
  const scheduledFor =
    hasScheduledChange && body.scheduled_for !== null ? String(body.scheduled_for ?? '') : null;
  const scheduledForValid =
    !hasScheduledChange || scheduledFor === null || Number.isFinite(Date.parse(scheduledFor));
  const hasChange = flags.some((f) => f === true || f === false) || hasScheduledChange;
  if (!id || !flagsValid || !scheduledForValid || !hasChange) {
    return Response.json(
      { error: 'id and at least one valid change are required' },
      { status: 400 },
    );
  }

  /** @param {import('postgres').Sql | import('postgres').TransactionSql} tx */
  const update = async (tx) => {
    const rows = await tx`
      UPDATE messages m SET
        is_unread   = COALESCE(${is_unread ?? null}::boolean, m.is_unread),
        is_starred  = COALESCE(${is_starred ?? null}::boolean, m.is_starred),
        is_archived = COALESCE(${is_archived ?? null}::boolean, m.is_archived),
        -- Keep also brings back a message Email Expiry deleted while its
        -- notice was still on screen: Cookie has no Trash to find it in. A
        -- message the owner deleted stays deleted. expired_at is cleared by
        -- a trigger whenever a message comes back (migration 0132).
        is_deleted  = COALESCE(${is_deleted ?? null}::boolean, m.is_deleted)
                      AND NOT (${is_kept ?? null}::boolean IS TRUE
                               AND ${is_deleted ?? null}::boolean IS NULL
                               AND m.expired_at IS NOT NULL),
        is_kept     = COALESCE(${is_kept ?? null}::boolean, m.is_kept),
        -- Every column this statement writes (and, via is_spam, the verdict
        -- written after it) is part of the message's search document, so
        -- clear the stamp in the same statement: the row is marked as
        -- drifted the instant it changes, whatever happens to the sync below.
        search_indexed_at = NULL,
        smart_snooze = CASE WHEN ${hasScheduledChange}::boolean THEN NULL ELSE m.smart_snooze END,
        scheduled_for = CASE
          WHEN ${hasScheduledChange}::boolean THEN ${scheduledFor}::timestamptz
          ELSE m.scheduled_for
        END
      WHERE m.id = ${id} AND m.user_id = ${userId}
      RETURNING m.id, m.is_unread, m.is_starred, m.is_archived, m.is_deleted, m.scheduled_for
    `;
    if (rows.length === 0) return null;
    if (is_spam === undefined) return rows[0];
    // The UPDATE above is the ownership check: the verdict only lands on a
    // row the caller was allowed to change.
    await applySpamVerdict(/** @type {import('postgres').TransactionSql} */ (tx), id, is_spam);
    return { ...rows[0], is_spam };
  };
  const message = is_spam === undefined ? await update(sql) : await sql.begin(update);
  if (!message) {
    return Response.json({ error: 'Message not found' }, { status: 404 });
  }
  deps.onMessageChanged?.(id);
  return Response.json({ message });
}
