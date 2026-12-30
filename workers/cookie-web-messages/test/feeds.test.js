import { describe, expect, it, vi } from 'vitest';
import {
  createFeed,
  deleteFeed,
  listFeedItems,
  listFeeds,
  syncFeedRow,
  updateFeed,
  updateFeedItem,
} from '../src/feeds.js';

const USER = '11111111-1111-1111-1111-111111111111';
const FEED_ID = '22222222-2222-2222-2222-222222222222';
const ITEM_ID = '33333333-3333-3333-3333-333333333333';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Example Blog</title>
    <link>https://blog.example/</link>
    <item>
      <title>First Post</title>
      <link>https://blog.example/first</link>
      <guid>first</guid>
      <pubDate>Mon, 28 Dec 2026 09:00:00 GMT</pubDate>
      <description><![CDATA[<p>Hello readers</p>]]></description>
    </item>
  </channel>
</rss>`;

/** @param {any[]} results */
function makeSql(results) {
  const queue = [...results];
  /** @type {any} */
  const sql = vi.fn(async () => queue.shift() ?? []);
  sql.json = (/** @type {unknown} */ value) => ({ __json: value });
  sql.begin = vi.fn(async (fn) => fn(sql));
  return sql;
}

/** @param {string} body @param {Partial<{status: number, headers: Record<string, string>, url: string, truncated: boolean}>} [opts] */
function fakeFetch(body, opts = {}) {
  return vi.fn(async () => ({
    status: opts.status ?? 200,
    headers: new Headers(opts.headers ?? {}),
    url: opts.url ?? 'https://blog.example/feed.xml',
    body: new TextEncoder().encode(body),
    truncated: opts.truncated ?? false,
  }));
}

describe('RSS feeds API', () => {
  it('lists feeds for the signed-in user', async () => {
    const sql = makeSql([
      [
        {
          id: FEED_ID,
          url: 'https://blog.example/feed.xml',
          title: 'Example Blog',
          site_url: 'https://blog.example/',
          last_fetched_at: '2026-12-28T09:00:00.000Z',
          last_error: null,
          created_at: '2026-12-28T08:00:00.000Z',
        },
      ],
    ]);
    const res = await listFeeds(sql, USER);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      feeds: [
        {
          id: FEED_ID,
          url: 'https://blog.example/feed.xml',
          title: 'Example Blog',
          siteUrl: 'https://blog.example/',
          lastFetchedAt: '2026-12-28T09:00:00.000Z',
          lastError: null,
          createdAt: '2026-12-28T08:00:00.000Z',
        },
      ],
    });
  });

  it('rejects invalid URLs before querying', async () => {
    const sql = makeSql([]);
    const res = await createFeed(sql, USER, { url: 'http://127.0.0.1/feed.xml' });
    expect(res.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('rejects duplicate subscriptions with 409', async () => {
    const sql = makeSql([[{ allowed: true }], [{ count: 1 }], [{ id: FEED_ID }]]);
    const res = await createFeed(sql, USER, { url: 'https://blog.example/feed.xml' });
    expect(res.status).toBe(409);
  });

  it('rate-limits feed creation and manual refresh with 429', async () => {
    const createRes = await createFeed(makeSql([[{ allowed: false }]]), USER, {
      url: 'https://blog.example/feed.xml',
    });
    expect(createRes.status).toBe(429);

    const refreshRes = await updateFeed(makeSql([[{ allowed: false }]]), USER, {
      id: FEED_ID,
      action: 'refresh',
    });
    expect(refreshRes.status).toBe(429);
  });

  it('rejects non-feed URLs with 400 and does not insert', async () => {
    const sql = makeSql([[{ allowed: true }], [{ count: 0 }], []]);
    const res = await createFeed(
      sql,
      USER,
      { url: 'https://blog.example/' },
      { fetchHttps: fakeFetch('<html><body>Hi</body></html>') },
    );
    expect(res.status).toBe(400);
    expect(sql.begin).not.toHaveBeenCalled();
  });

  it('creates a feed, stores initial items, and returns 201', async () => {
    const row = {
      id: FEED_ID,
      url: 'https://blog.example/feed.xml',
      title: 'Example Blog',
      site_url: 'https://blog.example/',
      last_fetched_at: '2026-12-28T09:01:00.000Z',
      last_error: null,
      created_at: '2026-12-28T09:01:00.000Z',
    };
    const sql = makeSql([[{ allowed: true }], [{ count: 0 }], [], [row], [], []]);
    const fetchHttps = fakeFetch(SAMPLE_RSS, { headers: { etag: '"v1"' } });
    const res = await createFeed(
      sql,
      USER,
      { url: 'https://blog.example/feed.xml' },
      { fetchHttps },
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      feed: {
        id: FEED_ID,
        title: 'Example Blog',
        siteUrl: 'https://blog.example/',
      },
    });
    expect(fetchHttps).toHaveBeenCalledTimes(1);
    expect(sql.begin).toHaveBeenCalledTimes(1);
  });

  it('handles 304 Not Modified during sync without rewriting items', async () => {
    const updated = {
      id: FEED_ID,
      url: 'https://blog.example/feed.xml',
      title: 'Example Blog',
      site_url: 'https://blog.example/',
      last_fetched_at: '2026-12-28T09:30:00.000Z',
      last_error: null,
      created_at: '2026-12-28T08:00:00.000Z',
    };
    const sql = makeSql([[updated]]);
    const fetchHttps = fakeFetch('', { status: 304, headers: { etag: '"v1"' } });
    const result = await syncFeedRow(
      sql,
      {
        id: FEED_ID,
        user_id: USER,
        url: 'https://blog.example/feed.xml',
        etag: '"v1"',
        last_modified: null,
      },
      { fetchHttps },
    );
    expect(result.ok).toBe(true);
    expect(result.feed?.lastError).toBeNull();
    expect(sql.begin).not.toHaveBeenCalled();
  });

  it('records fetch errors in last_error without throwing', async () => {
    const sql = makeSql([
      [
        {
          id: FEED_ID,
          url: 'https://blog.example/feed.xml',
          title: 'Example Blog',
          site_url: null,
          last_fetched_at: '2026-12-28T09:30:00.000Z',
          last_error: 'Feed responded with status 500',
          created_at: '2026-12-28T08:00:00.000Z',
        },
      ],
    ]);
    const fetchHttps = fakeFetch('', { status: 500 });
    const result = await syncFeedRow(
      sql,
      {
        id: FEED_ID,
        user_id: USER,
        url: 'https://blog.example/feed.xml',
        etag: null,
        last_modified: null,
      },
      { fetchHttps },
    );
    expect(result.ok).toBe(false);
    expect(result.feed?.lastError).toBe('Feed responded with status 500');
  });

  it('validates update, delete, listFeedItems, and updateFeedItem inputs', async () => {
    const sql = makeSql([]);
    expect((await updateFeed(sql, USER, { id: 'bad', title: 'X' })).status).toBe(400);
    expect((await updateFeed(sql, USER, { id: FEED_ID, title: '  ' })).status).toBe(400);
    expect((await deleteFeed(sql, USER, 'bad')).status).toBe(400);
    expect((await listFeedItems(sql, USER, new URLSearchParams('since=not-a-date'))).status).toBe(
      400,
    );
    expect((await updateFeedItem(sql, USER, { id: 'bad', isDone: true })).status).toBe(400);
    expect((await updateFeedItem(sql, USER, { id: ITEM_ID })).status).toBe(400);
  });

  it('deletes a feed for the owner and returns 204', async () => {
    const sql = makeSql([[]]);
    const res = await deleteFeed(sql, USER, FEED_ID);
    expect(res.status).toBe(204);
  });
});
