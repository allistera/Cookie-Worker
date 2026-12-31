// Followed RSS/Atom feeds for The Feed. Subscriptions are owned per user,
// fetched through shared/safe-https.js (public HTTPS only, DoH-checked,
// redirect-validated, capped body), and stored separately from messages so blog
// posts never enter Inbox, Search, Spam, or AI sorting.

import { createSql, endSql } from '../../../shared/db.js';
import { validId, validTimestamp } from '../../../shared/pagination.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { MAX_FEED_TITLE_LENGTH, parseFeed, validFeedUrl } from '../../../shared/rssFeed.js';
import { requestPublicHttps } from '../../../shared/safe-https.js';

const MAX_FEEDS_PER_USER = 100;
const FEED_RATE_LIMIT = { limit: 20, windowMs: 60_000 };
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const MAX_ERROR_CHARS = 500;
// One cron run refreshes every feed that is due, up to this many. A feed takes
// three subrequests (two DNS checks and the fetch) and up to 18 with redirects,
// so this stays under the 10,000 a Worker may make in one invocation.
const SYNC_MAX_FEEDS = 500;
const SYNC_CONCURRENCY = 5;
// No feed is started after this long: a cron run is stopped at 15 minutes.
const SYNC_TIME_BUDGET_MS = 10 * 60_000;
// Shorter than the half hour between runs. A feed is fetched a little after
// its run begins, so at 30 minutes it would miss every other run.
const SYNC_INTERVAL_MINUTES = 20;
const RETENTION_DAYS = 90;
const MAX_ITEMS_RESPONSE = 200;
const FEED_ACCEPT =
  'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1';
const USER_AGENT = 'Cookie-Feed/1.0 (+https://mail.infinitywave.online)';

const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const invalid = (error) => reply({ error }, 400);

/** @param {unknown} value */
function truncateError(value) {
  const message = value instanceof Error ? value.message : String(value ?? 'Fetch failed');
  const clean = message.replace(/[\r\n\0]+/g, ' ').trim();
  return clean.length > MAX_ERROR_CHARS ? clean.slice(0, MAX_ERROR_CHARS) : clean || 'Fetch failed';
}

/**
 * Maps a database rss_feeds row to its API response shape.
 * @param {any} row
 */
function feedDto(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    siteUrl: row.site_url ?? null,
    lastFetchedAt: row.last_fetched_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
  };
}

/**
 * Maps a database rss_feed_items row (joined with rss_feeds) to its API shape.
 * @param {any} row
 */
function itemDto(row) {
  return {
    id: row.id,
    feedId: row.feed_id,
    feedTitle: row.feed_title,
    siteUrl: row.site_url ?? null,
    url: row.url,
    title: row.title,
    author: row.author ?? null,
    summary: row.summary ?? '',
    contentHtml: row.content_html ?? null,
    publishedAt: row.published_at,
    isRead: Boolean(row.is_read),
    isDone: Boolean(row.is_done),
  };
}

/**
 * Fetches and parses a remote RSS/Atom feed safely.
 *
 * @param {string} url
 * @param {{etag?: string | null, lastModified?: string | null}} [validators]
 * @param {typeof requestPublicHttps} [fetchHttps]
 */
async function fetchAndParseFeed(url, validators = {}, fetchHttps = requestPublicHttps) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: FEED_ACCEPT,
    'User-Agent': USER_AGENT,
  };
  if (validators.etag) headers['If-None-Match'] = validators.etag;
  if (validators.lastModified) headers['If-Modified-Since'] = validators.lastModified;

  const response = await fetchHttps(url, {
    headers,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    maxResponseBytes: MAX_FEED_BYTES,
  });

  if (response.status === 304) {
    return {
      notModified: true,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
    };
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Feed responded with status ${response.status}`);
  }
  if (response.truncated) {
    throw new Error('The feed is too large');
  }

  const xml = new TextDecoder('utf-8', { fatal: false }).decode(response.body ?? new Uint8Array(0));
  const parsed = parseFeed(xml, response.url || url);
  if (!parsed) {
    throw new Error("That URL doesn't look like an RSS or Atom feed.");
  }

  return {
    notModified: false,
    parsed,
    etag: response.headers.get('etag')?.slice(0, 500) ?? null,
    lastModified: response.headers.get('last-modified')?.slice(0, 500) ?? null,
  };
}

/**
 * Upserts parsed items for one feed and prunes entries older than RETENTION_DAYS.
 * Existing rows keep their stored published_at when the feed omits a date so
 * undated posts do not float to Today on every refresh.
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {string} feedId
 * @param {import('../../../shared/rssFeed.js').ParsedFeedItem[]} items
 */
async function upsertFeedItems(sql, userId, feedId, items) {
  if (items.length) {
    const nowIso = new Date().toISOString();
    // Deduplicate by guid (last entry wins, matching sequential upserts) so a
    // feed with duplicate guids never triggers Postgres error 21000 in a bulk
    // INSERT ... ON CONFLICT DO UPDATE statement.
    /** @type {Map<string, any>} */
    const byGuid = new Map();
    for (const item of items) {
      const publishedAt = item.publishedAt instanceof Date ? item.publishedAt : null;
      byGuid.set(item.guid, {
        guid: item.guid,
        url: item.url,
        title: item.title,
        author: item.author ?? null,
        summary: item.summary ?? null,
        content_html: item.contentHtml ?? null,
        published_at: publishedAt ? publishedAt.toISOString() : nowIso,
        has_date: Boolean(publishedAt),
      });
    }
    const rows = [...byGuid.values()];
    await sql`
      WITH incoming AS (
        SELECT
          r.guid,
          r.url,
          r.title,
          r.author,
          r.summary,
          r.content_html,
          r.published_at,
          r.has_date
        FROM jsonb_to_recordset(${sql.json(rows)}) AS r(
          guid text,
          url text,
          title text,
          author text,
          summary text,
          content_html text,
          published_at timestamptz,
          has_date boolean
        )
      )
      INSERT INTO rss_feed_items (
        feed_id, user_id, guid, url, title, author, summary, content_html, published_at
      )
      SELECT
        ${feedId},
        ${userId},
        guid,
        url,
        title,
        author,
        summary,
        content_html,
        published_at
      FROM incoming
      ON CONFLICT (feed_id, guid) DO UPDATE SET
        url = excluded.url,
        title = excluded.title,
        author = excluded.author,
        summary = excluded.summary,
        content_html = excluded.content_html,
        published_at = CASE
          WHEN COALESCE((SELECT i.has_date FROM incoming i WHERE i.guid = excluded.guid), false)
            THEN excluded.published_at
          ELSE rss_feed_items.published_at
        END
    `;
  }
  await sql`
    DELETE FROM rss_feed_items
    WHERE feed_id = ${feedId}
      AND user_id = ${userId}
      AND published_at < now() - make_interval(days => ${RETENTION_DAYS})
  `;
}

/**
 * GET /messages/feeds
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function listFeeds(sql, userId) {
  const rows = await sql`
    SELECT id, url, title, site_url, last_fetched_at, last_error, created_at
    FROM rss_feeds
    WHERE user_id = ${userId}
    ORDER BY created_at ASC, id ASC
  `;
  return reply({ feeds: rows.map(feedDto) });
}

/**
 * POST /messages/feeds
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} input
 * @param {{fetchHttps?: typeof requestPublicHttps}} [options]
 */
export async function createFeed(sql, userId, input, options = {}) {
  const url = validFeedUrl(input?.url);
  if (!url) return invalid('Enter a valid public https:// RSS or Atom feed URL.');

  if (!(await allowRequest(sql, userId, 'feeds', FEED_RATE_LIMIT))) {
    return reply({ error: 'Too many feed requests. Please try again shortly.' }, 429);
  }

  const [{ count }] = await sql`
    SELECT count(*)::int AS count FROM rss_feeds WHERE user_id = ${userId}
  `;
  if (count >= MAX_FEEDS_PER_USER) {
    return invalid(`You can follow up to ${MAX_FEEDS_PER_USER} feeds.`);
  }

  const [existing] = await sql`
    SELECT id FROM rss_feeds WHERE user_id = ${userId} AND url = ${url}
  `;
  if (existing) return reply({ error: 'You are already following this feed.' }, 409);

  let fetched;
  try {
    fetched = await fetchAndParseFeed(url, {}, options.fetchHttps);
  } catch (err) {
    const message = truncateError(err);
    const isClientIssue = message.includes("doesn't look like an RSS or Atom feed");
    return reply({ error: message }, isClientIssue ? 400 : 502);
  }
  if (fetched.notModified || !fetched.parsed) {
    return reply({ error: 'Could not read that feed.' }, 502);
  }

  const parsed = fetched.parsed;
  const customTitle =
    typeof input?.title === 'string'
      ? input.title.replaceAll('\0', '').trim().slice(0, MAX_FEED_TITLE_LENGTH)
      : '';
  const title = customTitle || parsed.title;

  const feed = await sql.begin(async (tx) => {
    const [inserted] = await tx`
      INSERT INTO rss_feeds (user_id, url, title, site_url, etag, last_modified, last_fetched_at, last_error)
      VALUES (
        ${userId}, ${url}, ${title}, ${parsed.siteUrl},
        ${fetched.etag}, ${fetched.lastModified}, now(), NULL
      )
      ON CONFLICT (user_id, url) DO NOTHING
      RETURNING id, url, title, site_url, last_fetched_at, last_error, created_at
    `;
    if (!inserted) return null;
    await upsertFeedItems(tx, userId, inserted.id, parsed.items);
    return inserted;
  });

  if (!feed) return reply({ error: 'You are already following this feed.' }, 409);
  return reply({ feed: feedDto(feed) }, 201);
}

/**
 * Refreshes one rss_feeds row from its remote URL, updating sync state and
 * recording any error without throwing.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} row
 * @param {{fetchHttps?: typeof requestPublicHttps, force?: boolean}} [options]
 */
export async function syncFeedRow(sql, row, options = {}) {
  try {
    const fetched = await fetchAndParseFeed(
      row.url,
      options.force ? {} : { etag: row.etag, lastModified: row.last_modified },
      options.fetchHttps,
    );
    if (fetched.notModified || !fetched.parsed) {
      if (fetched.notModified) {
        const [updated] = await sql`
          UPDATE rss_feeds
          SET last_fetched_at = now(),
              last_error = NULL,
              etag = COALESCE(${fetched.etag}, etag),
              last_modified = COALESCE(${fetched.lastModified}, last_modified)
          WHERE id = ${row.id} AND user_id = ${row.user_id}
          RETURNING id, url, title, site_url, last_fetched_at, last_error, created_at
        `;
        return { ok: true, feed: updated ? feedDto(updated) : null };
      }
      throw new Error('Could not read that feed.');
    }
    const parsed = fetched.parsed;
    const updated = await sql.begin(async (tx) => {
      const [saved] = await tx`
        UPDATE rss_feeds
        SET site_url = COALESCE(${parsed.siteUrl}, site_url),
            etag = ${fetched.etag},
            last_modified = ${fetched.lastModified},
            last_fetched_at = now(),
            last_error = NULL
        WHERE id = ${row.id} AND user_id = ${row.user_id}
        RETURNING id, url, title, site_url, last_fetched_at, last_error, created_at
      `;
      if (!saved) return null;
      await upsertFeedItems(tx, row.user_id, row.id, parsed.items);
      return saved;
    });
    return { ok: true, feed: updated ? feedDto(updated) : null };
  } catch (err) {
    const errorMessage = truncateError(err);
    const [updated] = await sql`
      UPDATE rss_feeds
      SET last_fetched_at = now(),
          last_error = ${errorMessage}
      WHERE id = ${row.id} AND user_id = ${row.user_id}
      RETURNING id, url, title, site_url, last_fetched_at, last_error, created_at
    `;
    return { ok: false, error: errorMessage, feed: updated ? feedDto(updated) : null };
  }
}

/**
 * PATCH /messages/feeds — refresh now (`action: 'refresh'`) or rename (`title`).
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} input
 * @param {{fetchHttps?: typeof requestPublicHttps}} [options]
 */
export async function updateFeed(sql, userId, input, options = {}) {
  if (!validId(input?.id)) return invalid('Invalid feed.');

  if (input?.action === 'refresh') {
    if (!(await allowRequest(sql, userId, 'feeds', FEED_RATE_LIMIT))) {
      return reply({ error: 'Too many feed requests. Please try again shortly.' }, 429);
    }
    const [row] = await sql`
      SELECT id, user_id, url, title, site_url, etag, last_modified, last_fetched_at, last_error, created_at
      FROM rss_feeds
      WHERE id = ${input.id} AND user_id = ${userId}
    `;
    if (!row) return reply({ error: 'Feed not found.' }, 404);
    const result = await syncFeedRow(sql, row, { fetchHttps: options.fetchHttps, force: true });
    if (!result.feed) return reply({ error: 'Feed not found.' }, 404);
    return reply({ feed: result.feed });
  }

  const title = typeof input?.title === 'string' ? input.title.replaceAll('\0', '').trim() : '';
  if (!title || title.length > MAX_FEED_TITLE_LENGTH) {
    return invalid('Enter a feed title (1–200 characters).');
  }

  const [updated] = await sql`
    UPDATE rss_feeds
    SET title = ${title}
    WHERE id = ${input.id} AND user_id = ${userId}
    RETURNING id, url, title, site_url, last_fetched_at, last_error, created_at
  `;
  return updated ? reply({ feed: feedDto(updated) }) : reply({ error: 'Feed not found.' }, 404);
}

/**
 * DELETE /messages/feeds?id=<uuid>
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 */
export async function deleteFeed(sql, userId, id) {
  if (!validId(id)) return invalid('Invalid feed.');
  await sql`DELETE FROM rss_feeds WHERE id = ${id} AND user_id = ${userId}`;
  return new Response(null, { status: 204 });
}

/**
 * GET /messages/feed-items?since=<iso>
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URLSearchParams} params
 */
export async function listFeedItems(sql, userId, params) {
  const rawSince = params.get('since');
  let since;
  if (rawSince) {
    if (!validTimestamp(rawSince)) return invalid('Invalid since timestamp.');
    since = new Date(rawSince);
  } else {
    const now = new Date();
    since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }

  const rows = await sql`
    SELECT i.id, i.feed_id, f.title AS feed_title, f.site_url,
           i.url, i.title, i.author, i.summary, i.content_html,
           i.published_at, i.is_read, i.is_done
    FROM rss_feed_items i
    JOIN rss_feeds f ON f.id = i.feed_id AND f.user_id = i.user_id
    WHERE i.user_id = ${userId}
      AND i.published_at >= ${since}
    ORDER BY i.published_at DESC, i.id DESC
    LIMIT ${MAX_ITEMS_RESPONSE}
  `;
  return reply({ items: rows.map(itemDto) });
}

/**
 * PATCH /messages/feed-items
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} input
 */
export async function updateFeedItem(sql, userId, input) {
  if (!validId(input?.id)) return invalid('Invalid feed item.');
  const hasDone = typeof input?.isDone === 'boolean';
  const hasRead = typeof input?.isRead === 'boolean';
  if (!hasDone && !hasRead) return invalid('Nothing to update.');

  const isDone = hasDone ? input.isDone : null;
  // Marking an item done also marks it read so its unread dot clears.
  const isRead = hasRead ? input.isRead : isDone === true ? true : null;

  const [updated] = await sql`
    UPDATE rss_feed_items i
    SET is_done = COALESCE(${isDone}, i.is_done),
        is_read = COALESCE(${isRead}, i.is_read)
    FROM rss_feeds f
    WHERE i.id = ${input.id}
      AND i.user_id = ${userId}
      AND f.id = i.feed_id
      AND f.user_id = i.user_id
    RETURNING i.id, i.feed_id, f.title AS feed_title, f.site_url,
              i.url, i.title, i.author, i.summary, i.content_html,
              i.published_at, i.is_read, i.is_done
  `;
  return updated
    ? reply({ item: itemDto(updated) })
    : reply({ error: 'Feed item not found.' }, 404);
}

/**
 * Scheduled refresh: polls feeds that have not been fetched in the last
 * SYNC_INTERVAL_MINUTES, oldest first, with bounded concurrency. Feeds left
 * over when the time is up are the first ones of the next run.
 *
 * @param {import('./sentry.js').MessagesEnv} env
 * @param {{fetchHttps?: typeof requestPublicHttps, now?: () => number}} [options]
 */
export async function refreshDueFeeds(env, options = {}) {
  const now = options.now ?? Date.now;
  const deadline = now() + SYNC_TIME_BUDGET_MS;
  const sql = createSql(env.HYPERDRIVE.connectionString);
  try {
    const due = await sql`
      SELECT id, user_id, url, title, site_url, etag, last_modified, last_fetched_at, last_error, created_at
      FROM rss_feeds
      WHERE last_fetched_at IS NULL
         OR last_fetched_at < now() - make_interval(mins => ${SYNC_INTERVAL_MINUTES})
      ORDER BY last_fetched_at ASC NULLS FIRST, id ASC
      LIMIT ${SYNC_MAX_FEEDS}
    `;
    if (!due.length) return { attempted: 0, succeeded: 0, failed: 0 };

    let succeeded = 0;
    let failed = 0;
    let next = 0;
    // Each lane takes the next feed as it finishes one, so a slow feed holds up
    // its own lane only.
    const lane = async () => {
      while (next < due.length && now() < deadline) {
        const row = due[next];
        next += 1;
        const result = await syncFeedRow(sql, row, { fetchHttps: options.fetchHttps });
        if (result.ok) succeeded += 1;
        else failed += 1;
      }
    };
    await Promise.all(Array.from({ length: SYNC_CONCURRENCY }, lane));
    const attempted = succeeded + failed;
    console.log(
      JSON.stringify({
        event: 'rss_feeds_refreshed',
        attempted,
        succeeded,
        failed,
        left: due.length - attempted,
      }),
    );
    return { attempted, succeeded, failed };
  } finally {
    await endSql(sql);
  }
}
