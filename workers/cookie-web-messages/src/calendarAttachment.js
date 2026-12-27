export const MAX_CALENDAR_ATTACHMENT_BYTES = 256 * 1024;

/**
 * @typedef {{
 *   filename?: string | null,
 *   content_type?: string | null,
 *   downloadable?: boolean,
 *   blob_url?: string | null,
 *   size_bytes?: number | string | null,
 * }} CalendarAttachment
 */

/** @param {unknown} value */
export function normalizeAttachmentSize(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

/** @param {CalendarAttachment} attachment */
export function isCalendarAttachment(attachment) {
  const filename = String(attachment?.filename ?? '').toLowerCase();
  const contentType = String(attachment?.content_type ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  const size = normalizeAttachmentSize(attachment?.size_bytes);
  return (
    (contentType === 'text/calendar' || filename.endsWith('.ics')) &&
    attachment?.downloadable === true &&
    Boolean(attachment?.blob_url) &&
    size !== null &&
    size <= MAX_CALENDAR_ATTACHMENT_BYTES
  );
}
