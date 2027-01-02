import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fetchStories, PicksError } from '../src/pick-sources.js';

const NOW = new Date('2027-01-02T06:00:00Z');
const RECENT = '2027-01-01T20:00:00Z';
const OLD = '2026-12-31T20:00:00Z';

/** @param {{title: string, link: string, date?: string, description?: string}[]} items */
const rss = (items) =>
  `<rss><channel><title>Feed</title><link>https://feed.example</link>${items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link>` +
        `<pubDate>${new Date(item.date ?? RECENT).toUTCString()}</pubDate>` +
        `<description>${item.description ?? ''}</description></item>`,
    )
    .join('')}</channel></rss>`;

/** @type {Record<string, any>} */
let replies;
/** @type {ReturnType<typeof vi.fn>} */
let fetchMock;

beforeEach(() => {
  replies = {};
  fetchMock = vi.fn(async (url) => {
    const { host } = new URL(String(url));
    const reply = replies[host] ?? (host === 'hn.algolia.com' ? { hits: [] } : rss([]));
    if (reply instanceof Error) throw reply;
    return new Response(typeof reply === 'string' ? reply : JSON.stringify(reply));
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hit = (overrides = {}) => ({
  objectID: '42',
  title: 'A new database',
  url: 'https://db.example/post',
  points: 250,
  created_at_i: Date.parse(RECENT) / 1000,
  ...overrides,
});

describe('fetchStories', () => {
  test('keeps only stories from the last 24 hours', async () => {
    replies['github.blog'] = rss([
      { title: 'New', link: 'https://github.blog/new' },
      { title: 'Old', link: 'https://github.blog/old', date: OLD },
      { title: 'Not out yet', link: 'https://github.blog/later', date: '2027-01-03T06:00:00Z' },
    ]);
    const { stories } = await fetchStories(NOW);
    expect(stories.map((story) => story.title)).toEqual(['New']);
  });

  test('asks Hacker News for stories with 100 points or more', async () => {
    await fetchStories(NOW);
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes('hn.algolia.com'));
    const params = new URL(String(call?.[0])).searchParams;
    expect(params.get('tags')).toBe('story');
    expect(params.get('numericFilters')).toBe(
      `created_at_i>=${Date.parse('2027-01-01T06:00:00Z') / 1000},points>=100`,
    );
  });

  test('links a Hacker News post with no url to its discussion', async () => {
    replies['hn.algolia.com'] = { hits: [hit({ url: undefined })] };
    const { stories } = await fetchStories(NOW);
    expect(stories[0].url).toBe('https://news.ycombinator.com/item?id=42');
  });

  test('describes a Hacker News post by its own text', async () => {
    replies['hn.algolia.com'] = {
      hits: [hit({ url: undefined, story_text: '<p>What &amp; why?</p>' })],
    };
    const { stories } = await fetchStories(NOW);
    expect(stories[0].description).toBe('What & why?');
  });

  test('drops a Hacker News link that is not a web address', async () => {
    replies['hn.algolia.com'] = { hits: [hit({ url: 'javascript:alert(1)' })] };
    expect((await fetchStories(NOW)).stories).toEqual([]);
  });

  test('names the source in meta', async () => {
    replies['hn.algolia.com'] = { hits: [hit()] };
    replies['simonwillison.net'] =
      `<feed><title>S</title><entry><title>Notes</title><link href="https://simonwillison.net/1"/>` +
      `<published>${RECENT}</published><summary>About models</summary></entry></feed>`;
    const { stories } = await fetchStories(NOW);
    expect(stories).toEqual([
      {
        title: 'Notes',
        url: 'https://simonwillison.net/1',
        description: 'About models',
        meta: 'Simon Willison',
      },
      {
        title: 'A new database',
        url: 'https://db.example/post',
        description: '',
        meta: 'Hacker News · ▲ 250',
      },
    ]);
  });

  test('prefers the direct feed source and summary when a story also appears on Hacker News', async () => {
    replies['hn.algolia.com'] = { hits: [hit({ url: 'https://github.blog/new' })] };
    replies['github.blog'] = rss([
      { title: 'New', link: 'https://github.blog/new/', description: 'Release details' },
    ]);
    const { stories } = await fetchStories(NOW);
    expect(stories).toEqual([
      {
        title: 'New',
        url: 'https://github.blog/new/',
        description: 'Release details',
        meta: 'GitHub Blog',
      },
    ]);
  });

  test('caps each feed to the newest 8 stories in the last 24 hours', async () => {
    replies['www.theverge.com'] = rss(
      Array.from({ length: 12 }, (_, index) => ({
        title: `Post ${index}`,
        link: `https://www.theverge.com/post-${index}`,
        date: new Date(Date.parse('2027-01-01T12:00:00Z') + index * 3_600_000).toISOString(),
      })),
    );
    const { stories } = await fetchStories(NOW);
    expect(stories).toHaveLength(8);
    expect(stories[0].title).toBe('Post 11');
    expect(stories[7].title).toBe('Post 4');
  });

  test('keeps the other sources when one fails', async () => {
    replies['hn.algolia.com'] = { hits: [hit()] };
    replies['github.blog'] = new Error('down');
    const { stories, failed } = await fetchStories(NOW);
    expect(stories).toHaveLength(1);
    expect(failed).toEqual(['GitHub Blog']);
  });

  test('counts a page that is not a feed as a failure', async () => {
    replies['github.blog'] = '<html><body>Just a moment</body></html>';
    expect((await fetchStories(NOW)).failed).toEqual(['GitHub Blog']);
  });

  test('throws PicksError "sources" when every source fails', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    const error = await fetchStories(NOW).catch((caught) => caught);
    expect(error).toBeInstanceOf(PicksError);
    expect(error.reason).toBe('sources');
  });
});
