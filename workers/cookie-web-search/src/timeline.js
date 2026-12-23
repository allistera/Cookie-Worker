// GET /timeline — what happened across Cookie in a date window: mail received
// and sent, tasks created, completed, reopened and deleted, documents created
// and edited. Assembled on read from the tables each app already keeps, so
// the history reaches back as far as they do. The Web adds ended calendar
// events from the calendar API, which merges Google.
import { validTimeZone } from '../../cookie-web-calendar/src/availabilityTime.js';

export const TIMELINE_KINDS = /** @type {const} */ ([
  'mail_received',
  'mail_sent',
  'task_created',
  'task_completed',
  'task_reopened',
  'task_deleted',
  'document_created',
  'document_edited',
]);
const MAIL_KINDS = new Set(['mail_received', 'mail_sent']);
const TASK_KINDS = new Set(['task_created', 'task_completed', 'task_reopened', 'task_deleted']);
const MAX_DAYS = 31;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {string | null} value */
function dayNumber(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over; a real date round-trips.
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms / DAY_MS;
}

/**
 * @typedef {{from: string, to: string, timeZone: string, kinds: Set<string>,
 *   person: string | null, project: string | null}} TimelineQuery
 * @param {URL} url
 * @returns {TimelineQuery | {error: string}}
 */
export function parseTimelineQuery(url) {
  const params = url.searchParams;
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const start = dayNumber(from);
  const end = dayNumber(to);
  if (start === null || end === null) return { error: 'from and to must be dates.' };
  if (end <= start || end - start > MAX_DAYS) return { error: 'Choose a window of 1 to 31 days.' };
  const timeZone = params.get('timeZone') ?? '';
  if (!validTimeZone(timeZone)) return { error: 'Unknown time zone.' };

  /** @type {Set<string>} */
  let kinds = new Set(TIMELINE_KINDS);
  const types = params.get('types');
  if (types) {
    const asked = types
      .split(',')
      .map((type) => type.trim())
      .filter(Boolean);
    const unknown = asked.find((type) => !kinds.has(type));
    if (unknown) return { error: `Unknown activity type: ${unknown}.` };
    kinds = new Set(asked);
  }

  const person = params.get('person')?.trim().toLowerCase() || null;
  const project = params.get('project')?.trim() || null;
  if (project && !UUID.test(project)) return { error: 'project must be a project id.' };
  // A filter that can only match one kind of activity hides the rest.
  if (person) kinds = new Set([...kinds].filter((kind) => MAIL_KINDS.has(kind)));
  if (project) kinds = new Set([...kinds].filter((kind) => TASK_KINDS.has(kind)));
  return { from, to, timeZone, kinds, person, project };
}
