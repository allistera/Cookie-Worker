// The Todoist REST API (unified v1) as the sync needs it: the signed-in
// account, and every page of projects, sections, active tasks and recently
// completed tasks. The one write is a task's completion (setTaskCompletion):
// closing it, or opening it again.
//
// Every list endpoint pages the same way (`cursor` in, `next_cursor` out,
// `limit` at most 200); listAll walks the pages so callers see one array.
// The completed-tasks endpoint keys its array `items` rather than `results`,
// hence the `key` parameter. A 401 or 403 is a TodoistAuthError so the sync
// can mark the connection as needing a new token rather than retrying it
// every hour; everything else is a TodoistApiError carrying the status.

import { fetchWithTimeout, readTextCapped } from '../../../../shared/fetch.js';
import { retryWithBackoff } from '../../../../shared/retry.js';

export const TODOIST_API_URL = 'https://api.todoist.com/api/v1';
export const PAGE_SIZE = 200;
// Pages are capped so a runaway cursor can never loop forever: 50 pages of
// 200 is ten thousand rows per list, far beyond a personal account.
export const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

export class TodoistApiError extends Error {
  /** @param {number} status @param {string} path */
  constructor(status, path) {
    super(`Todoist responded ${status} for ${path}`);
    this.name = 'TodoistApiError';
    this.status = status;
  }
}

export class TodoistAuthError extends TodoistApiError {
  /** @param {number} status @param {string} path */
  constructor(status, path) {
    super(status, path);
    this.name = 'TodoistAuthError';
  }
}

/**
 * @param {string} token
 * @param {string} path Absolute API path such as `/tasks`.
 * @param {Record<string, string>} query
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<any>}
 */
async function getJson(token, path, query, fetchImpl) {
  const url = new URL(`${TODOIST_API_URL}${path}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return retryWithBackoff(
    () =>
      fetchWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        },
        async (response) => {
          if (response.status === 401 || response.status === 403) {
            throw new TodoistAuthError(response.status, path);
          }
          if (!response.ok) throw new TodoistApiError(response.status, path);
          const text = await readTextCapped(response, MAX_BODY_BYTES);
          try {
            return JSON.parse(text);
          } catch {
            throw new TodoistApiError(response.status, path);
          }
        },
        REQUEST_TIMEOUT_MS,
        fetchImpl,
      ),
    {
      // A brief Todoist outage should not cost an entire scheduled sync
      // (COOKIE-WEB-1F). Retry just this GET/page once, within its own timeout.
      attempts: 2,
      baseDelayMs: 1000,
      isRetryable: (error) =>
        error instanceof TodoistApiError && error.status >= 500 && error.status <= 599,
    },
  );
}

/**
 * Every row of a paginated list.
 *
 * @param {string} token
 * @param {string} path
 * @param {{query?: Record<string, string>, key?: string, fetchImpl?: typeof fetch}} [options]
 * @returns {Promise<any[]>}
 */
export async function listAll(
  token,
  path,
  { query = {}, key = 'results', fetchImpl = fetch } = {},
) {
  /** @type {any[]} */
  const rows = [];
  /** @type {string | null} */
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = await getJson(
      token,
      path,
      { ...query, limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) },
      fetchImpl,
    );
    const items = body?.[key];
    if (!Array.isArray(items)) throw new TodoistApiError(200, path);
    rows.push(...items);
    cursor = typeof body.next_cursor === 'string' && body.next_cursor ? body.next_cursor : null;
    if (!cursor) return rows;
  }
  throw new TodoistApiError(200, `${path} (too many pages)`);
}

/**
 * The account the token belongs to. Used when a token is saved: a rejected
 * token fails here, before anything is stored, and the email and time zone
 * come back for Settings and the sync schedule.
 *
 * @param {string} token
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{id: string | null, email: string | null, timeZone: string | null}>}
 */
export async function fetchAccount(token, fetchImpl = fetch) {
  const user = await getJson(token, '/user', {}, fetchImpl);
  const id =
    typeof user?.id === 'string' || typeof user?.id === 'number'
      ? String(user.id).slice(0, 64)
      : '';
  const email = typeof user?.email === 'string' ? user.email.trim().slice(0, 320) : '';
  const timeZone =
    typeof user?.tz_info?.timezone === 'string' ? user.tz_info.timezone.trim().slice(0, 100) : '';
  return { id: id || null, email: email || null, timeZone: timeZone || null };
}

/**
 * Tells Todoist a task was completed (`close`) or marked not done again
 * (`reopen`). Closing a repeating task moves it to its next occurrence, as
 * ticking it in Todoist does, so the request is sent once and never retried
 * here: a second close would skip an occurrence.
 *
 * Answers whether Todoist took it. A rejected token (401) and a failure
 * worth another go (a rate limit, a server error, a timeout) throw, so the
 * caller keeps the change for later. Any other refusal — the task is gone,
 * or Todoist will not change it — answers false: sending it again would be
 * refused again.
 *
 * @param {string} token
 * @param {string} taskId The task's Todoist id.
 * @param {'close' | 'reopen'} action
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<boolean>}
 */
export async function setTaskCompletion(token, taskId, action, fetchImpl = fetch) {
  // The id stays out of the error, which reaches logs and Sentry.
  const path = `/tasks/:id/${action}`;
  return fetchWithTimeout(
    `${TODOIST_API_URL}/tasks/${encodeURIComponent(taskId)}/${action}`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
    async (response) => {
      if (response.status === 401) throw new TodoistAuthError(response.status, path);
      if (response.status === 429 || response.status >= 500) {
        throw new TodoistApiError(response.status, path);
      }
      return response.ok;
    },
    REQUEST_TIMEOUT_MS,
    fetchImpl,
  );
}

/**
 * Everything one sync run reads, fetched in sequence so a personal token
 * never fires four requests at once at Todoist's per-user rate limit. The
 * projects are always read (the sync needs to know which is the Inbox); the
 * sections, tasks and completions only when the run will write tasks.
 *
 * @param {string} token
 * @param {{completedSince: Date, completedUntil: Date, includeTasks?: boolean, fetchImpl?: typeof fetch}} options
 */
export async function fetchSnapshot(
  token,
  { completedSince, completedUntil, includeTasks = true, fetchImpl = fetch },
) {
  const projects = await listAll(token, '/projects', { fetchImpl });
  if (!includeTasks) return { projects, sections: [], tasks: [], completed: [] };
  const sections = await listAll(token, '/sections', { fetchImpl });
  const tasks = await listAll(token, '/tasks', { fetchImpl });
  const completed = await listAll(token, '/tasks/completed/by_completion_date', {
    key: 'items',
    query: { since: completedSince.toISOString(), until: completedUntil.toISOString() },
    fetchImpl,
  });
  return { projects, sections, tasks, completed };
}
