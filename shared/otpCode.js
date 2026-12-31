// Extracts one-time verification / login codes from recent unread mail so
// Today can surface them immediately, even before AI classification finishes.

export const LIVE_CODE_WINDOW_MINUTES = 15;
const BODY_SCAN_LIMIT = 4_000;

const OTP_PHRASE_RE =
  /\b(?:verification|verify|one[- ]time|passcode|security|login|log[- ]in|sign[- ]in|signin|auth(?:entication)?|confirmation|confirm|2fa|two[- ]factor|mfa|otp|access|recovery)\s+(?:code|pin|passcode|token|number)\b|\b(?:one[- ]time\s+password|verification\s+pin|login\s+pin)\b|\b(?:your|enter|use)\s+(?:the\s+)?(?:verification|security|login|sign[- ]in|one[- ]time|confirmation|auth(?:entication)?|2fa)?\s*(?:code|otp|passcode|pin)\b/i;

const PROMO_CODE_RE =
  /\b(?:promo(?:tional)?|coupon|discount|voucher|referral|offer|gift|saving|checkout|redeem)\s+code\b/i;

const URL_RE = /https?:\/\/\S+/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

// Prefix-style codes like G-482910 or A-123456.
const PREFIXED_CODE_RE = /\b([A-Z]-\d{4,8})\b/;
// Grouped numeric codes like 482-910 or 482 910 (6 or 8 digits in two halves).
const GROUPED_NUMERIC_RE = /(?<![\d-])(\d{3}[\s-]\d{3}|\d{4}[\s-]\d{4})(?![\d-])/;
// Plain 4-8 digit numeric code.
const PLAIN_NUMERIC_RE = /(?<![\d#])(\d{4,8})(?!\d)/;
// Standalone code line in an email body (very common in HTML-to-text OTP mail).
const STANDALONE_LINE_RE =
  /^(?:([A-Z]-\d{4,8})|(\d{4,8})|(\d{3}[\s-]\d{3})|(\d{4}[\s-]\d{4})|([A-Z0-9]{6,8}))$/;

// Code immediately following an explicit cue phrase.
const AFTER_CUE_RE =
  /(?:(?:verification|security|login|log[- ]in|sign[- ]in|one[- ]time|confirmation|auth(?:entication)?|2fa|access)\s+(?:code|pin|passcode)|(?:passcode|otp|pin|code))\s*(?:is|:|\u2014|-)?\s*(?:\r?\n\s*)?([A-Z]-\d{4,8}|\d{3}[\s-]\d{3}|\d{4}[\s-]\d{4}|\d{4,8}|(?=[A-Z0-9-]{6,8}\b)(?=[A-Z0-9-]*\d)[A-Z0-9]{6,8})\b/i;

// Code immediately before "is your ... code".
const BEFORE_CUE_RE =
  /\b([A-Z]-\d{4,8}|\d{3}[\s-]\d{3}|\d{4}[\s-]\d{4}|\d{4,8})\s+is\s+your\s+(?:[\w-]+\s+){0,3}(?:code|otp|passcode|pin)\b/i;

const DATE_YEAR_CONTEXT_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|copyright|©)\s*$/i;

/** @param {string | null | undefined} text */
function sanitize(text) {
  return String(text ?? '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(URL_RE, ' ')
    .replace(EMAIL_RE, ' ');
}

/** @param {string} candidate @param {string} source @param {number} index */
function looksLikeCalendarYear(candidate, source, index) {
  if (!/^(?:19\d\d|20[0-3]\d)$/.test(candidate)) return false;
  const before = source.slice(Math.max(0, index - 24), index);
  return DATE_YEAR_CONTEXT_RE.test(before);
}

/** @param {string} raw */
function normalizeCode(raw) {
  return raw.replace(/\s+/g, ' ').trim();
}

/** @param {string} text */
function extractFromSubject(text) {
  const beforeCue = BEFORE_CUE_RE.exec(text);
  if (beforeCue) return normalizeCode(beforeCue[1]);

  const afterCue = AFTER_CUE_RE.exec(text);
  if (afterCue && !looksLikeCalendarYear(afterCue[1], text, afterCue.index)) {
    return normalizeCode(afterCue[1]);
  }

  for (const re of [PREFIXED_CODE_RE, GROUPED_NUMERIC_RE, PLAIN_NUMERIC_RE]) {
    const match = re.exec(text);
    if (match && !looksLikeCalendarYear(match[1], text, match.index)) {
      return normalizeCode(match[1]);
    }
  }
  return null;
}

/** @param {string} text */
function extractFromBody(text) {
  const beforeCue = BEFORE_CUE_RE.exec(text);
  if (beforeCue) return normalizeCode(beforeCue[1]);

  const afterCue = AFTER_CUE_RE.exec(text);
  if (afterCue && !looksLikeCalendarYear(afterCue[1], text, afterCue.index)) {
    return normalizeCode(afterCue[1]);
  }

  // Many OTP emails place the code by itself on a line so it renders large.
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length > 16) continue;
    const match = STANDALONE_LINE_RE.exec(line);
    if (!match) continue;
    const candidate = normalizeCode(line);
    // An alphanumeric standalone line needs at least one digit (avoids words like "VERIFY").
    if (!/\d/.test(candidate)) continue;
    if (/^(?:19\d\d|20[0-3]\d)$/.test(candidate)) continue;
    return candidate;
  }

  const prefixed = PREFIXED_CODE_RE.exec(text);
  if (prefixed) return normalizeCode(prefixed[1]);

  return null;
}

/**
 * Determines whether a recent unread email is a one-time verification code and
 * extracts the code when present.
 *
 * Pre-enrichment mail (expiryType !== 'code') must both match an OTP phrase and
 * yield a concrete code, avoiding false positives before AI classification.
 * Mail already classified as `expiryType === 'code'` is surfaced even when it
 * only contains a sign-in link (`code: null`).
 *
 * @param {{
 *   subject?: string | null,
 *   bodyText?: string | null,
 *   snippet?: string | null,
 *   expiryType?: string | null,
 * }} input
 * @returns {{ matched: boolean, code: string | null }}
 */
export function extractOtpCode({ subject, bodyText, snippet, expiryType }) {
  const cleanSubject = sanitize(subject);
  const cleanBody = sanitize(bodyText || snippet).slice(0, BODY_SCAN_LIMIT);
  const combined = `${cleanSubject}\n${cleanBody}`;
  const classifiedCode = expiryType === 'code';

  if (!classifiedCode) {
    const hasOtpPhrase = OTP_PHRASE_RE.test(combined);
    if (!hasOtpPhrase) return { matched: false, code: null };
    if (
      PROMO_CODE_RE.test(combined) &&
      !/\b(?:verification|security|login|sign[- ]in|one[- ]time|2fa|two[- ]factor|otp|passcode)\b/i.test(
        combined,
      )
    ) {
      return { matched: false, code: null };
    }
  }

  const code = extractFromSubject(cleanSubject) ?? extractFromBody(cleanBody);
  if (classifiedCode) return { matched: true, code };
  return code ? { matched: true, code } : { matched: false, code: null };
}
