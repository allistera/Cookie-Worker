import { bindingSender } from '../../../shared/emailSender.js';

// Cookie-Web's api/send.js stops waiting for this Worker after 25 seconds. A
// user send therefore gets 20 seconds for its provider call, so the answer
// still arrives inside that cap. Automatic replies run behind another request
// and keep the shorter 10-second budget.
export const AUTO_REPLY_PROVIDER_TIMEOUT_MS = 10_000;
export const USER_SEND_PROVIDER_TIMEOUT_MS = 20_000;

// Cloudflare refused this exact message; sending it unchanged fails again.
const REJECTED =
  /^E_(VALIDATION_ERROR|FIELD_MISSING|TOO_MANY_\w+|CONTENT_TOO_LARGE|RECIPIENT_\w+|HEADERS?_\w+)$/;
// Nothing was sent, and the same message can succeed later: a limit, or a
// sending domain or account that is not ready.
const NOT_SENT =
  /^E_(RATE_LIMIT_EXCEEDED|DAILY_LIMIT_EXCEEDED|EMAIL_SENDING_NOT_READY|ACCOUNT_SUSPENDED|SENDER_\w+)$/;

/**
 * What a failed send means for the delivery. Cloudflare has no idempotency
 * key, so only an error that proves nothing went out may be retried. Any
 * other failure is uncertain: a second call could send a second copy.
 * @param {unknown} error
 * @returns {'rejected' | 'not_sent' | 'uncertain'}
 */
function failureStatus(error) {
  const code = String(/** @type {{code?: unknown}} */ (error)?.code ?? '');
  if (REJECTED.test(code)) return 'rejected';
  if (NOT_SENT.test(code)) return 'not_sent';
  // The binding throws a TypeError without a code for a malformed message.
  if (!code && error instanceof TypeError) return 'rejected';
  return 'uncertain';
}

/**
 * The frozen delivery payload as the binding takes it.
 * @param {Record<string, any>} payload
 * @returns {EmailMessageBuilder}
 */
function bindingMessage({ from, attachments, ...message }) {
  return /** @type {EmailMessageBuilder} */ ({
    ...message,
    from: bindingSender(from),
    ...(attachments?.length
      ? {
          attachments: attachments.map((/** @type {any} */ attachment) => ({
            content: attachment.content,
            filename: attachment.filename,
            type: attachment.contentType,
            disposition: 'attachment',
          })),
        }
      : {}),
  });
}

/**
 * Sends one email through Cloudflare Email Service. The binding takes no
 * AbortSignal, so running out of time stops the wait, not the send, and the
 * outcome is uncertain. Neither provider messages nor private content enter
 * logs; the error code does.
 *
 * `timeoutMs` is the caller's budget for this call, capped at the user-send
 * budget.
 * @param {SendEmail} binding
 * @param {Record<string, any>} payload
 * @param {number} [timeoutMs]
 * @returns {Promise<{status: 'sent' | 'rejected' | 'not_sent' | 'uncertain', providerId: string | null}>}
 */
export async function sendEmail(binding, payload, timeoutMs = AUTO_REPLY_PROVIDER_TIMEOUT_MS) {
  const budgetMs = Math.max(1, Math.min(USER_SEND_PROVIDER_TIMEOUT_MS, timeoutMs));
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    const result = await Promise.race([
      binding.send(bindingMessage(payload)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, budgetMs, null);
      }),
    ]);
    if (typeof result?.messageId === 'string' && result.messageId)
      return { status: 'sent', providerId: result.messageId };
    console.warn(JSON.stringify({ event: 'email_send_unconfirmed', timedOut: result === null }));
    return { status: 'uncertain', providerId: null };
  } catch (error) {
    const status = failureStatus(error);
    const code = /^E_[A-Z_]{1,60}$/.exec(String(/** @type {any} */ (error)?.code ?? ''))?.[0];
    console.warn(JSON.stringify({ event: 'email_send_failed', status, code: code ?? null }));
    return { status, providerId: null };
  } finally {
    clearTimeout(timer);
  }
}
