import { fetchWithTimeout, readTextCapped } from '../../../shared/fetch.js';
import { htmlToText } from '../../../shared/htmlToText.js';
import { parseFeed, validFeedLink } from '../../../shared/rssFeed.js';

// Where news picks come from: Hacker News and a fixed list of technology
// feeds, over the last 24 hours. Choosing and summarising happen in picks.js.

const HACKER_NEWS = 'Hacker News';
const HACKER_NEWS_URL = 'https://hn.algolia.com/api/v1/search';
export const DISCUSSION_URL = 'https://news.ycombinator.com/item';
const HACKER_NEWS_MIN_POINTS = 100;
const HACKER_NEWS_COUNT = 25;
const MAX_STORIES_PER_FEED = 8;
const FEEDS = [
  { name: 'Simon Willison', url: 'https://simonwillison.net/atom/everything/' },
  { name: 'Sean Goedecke', url: 'https://www.seangoedecke.com/rss.xml' },
  { name: 'GitHub Blog', url: 'https://github.blog/feed/' },
  { name: 'Cloudflare Blog', url: 'https://blog.cloudflare.com/rss/' },
  { name: 'Hugging Face', url: 'https://huggingface.co/blog/feed.xml' },
  { name: 'MIT Technology Review', url: 'https://www.technologyreview.com/feed/' },
  { name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' },
  { name: 'Lobsters', url: 'https://lobste.rs/rss' },
  { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
  { name: 'TechCrunch', url: 'https://techcrunch.com/feed/' },
  { name: 'The Register', url: 'https://www.theregister.com/headlines.atom' },
  { name: '404 Media', url: 'https://www.404media.co/rss/' },
  { name: 'IEEE Spectrum', url: 'https://spectrum.ieee.org/feeds/feed.rss' },
  { name: 'LWN', url: 'https://lwn.net/headlines/rss' },
  { name: 'The New Stack', url: 'https://thenewstack.io/feed/' },
  { name: 'InfoQ', url: 'https://feed.infoq.com/' },
  { name: 'BleepingComputer', url: 'https://www.bleepingcomputer.com/feed/' },
  { name: 'BBC Technology', url: 'https://feeds.bbci.co.uk/news/technology/rss.xml' },
  { name: 'OpenAI', url: 'https://openai.com/news/rss.xml' },
  { name: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml' },
];
const WINDOW_MS = 24 * 3_600_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const USER_AGENT = 'cookie-data-enricher';

/** @typedef {{title: string, url: string, description: string, meta: string}} Story */

/** A run that could not produce picks, and the step that stopped it. */
export class PicksError extends Error {
  /** @param {'sources' | 'scoring'} reason @param {unknown} [cause] */
  constructor(reason, cause) {
    super(`News picks failed: ${reason}`, { cause });
    this.name = 'PicksError';
    this.reason = reason;
  }
}

/** @param {string} url */
function fetchText(url) {
  return fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } }, async (response) => {
    if (!response.ok) throw new Error(`${new URL(url).host} responded ${response.status}`);
    return readTextCapped(response, MAX_BODY_BYTES);
  });
}

/** @param {number} since @returns {Promise<Story[]>} */
async function fetchHackerNews(since) {
  const query = new URLSearchParams({
    tags: 'story',
    hitsPerPage: String(HACKER_NEWS_COUNT),
    numericFilters: `created_at_i>=${Math.floor(since / 1000)},points>=${HACKER_NEWS_MIN_POINTS}`,
  });
  const body = JSON.parse(await fetchText(`${HACKER_NEWS_URL}?${query}`));
  if (!Array.isArray(body?.hits)) throw new Error('Hacker News sent no list of stories');
  /** @type {Story[]} */
  const stories = [];
  for (const hit of body.hits) {
    // A post with no outside link (Ask HN) is its own discussion page.
    const url = hit?.url
      ? validFeedLink(hit.url, null)
      : `${DISCUSSION_URL}?id=${encodeURIComponent(String(hit?.objectID))}`;
    if (!hit?.title || !url) continue;
    stories.push({
      title: String(hit.title),
      url,
      description: htmlToText(hit.story_text),
      meta: `${HACKER_NEWS} · ▲ ${Number(hit.points) || 0}`,
    });
  }
  return stories;
}

/** @param {{name: string, url: string}} feed @param {number} since @param {number} until @returns {Promise<Story[]>} */
async function fetchFeed({ name, url }, since, until) {
  const feed = parseFeed(await fetchText(url), url);
  if (!feed) throw new Error(`${name} did not send a feed`);
  return feed.items
    .filter(({ publishedAt }) => {
      const published = publishedAt?.getTime() ?? 0;
      return published >= since && published <= until;
    })
    .sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0))
    .slice(0, MAX_STORIES_PER_FEED)
    .map((item) => ({ title: item.title, url: item.url, description: item.summary, meta: name }));
}

/**
 * The last day's stories from every source that answered, each address once.
 * Direct feeds run before Hacker News so a story published by one of them
 * keeps its original publication name and summary when it also hits HN.
 *
 * @param {Date} now
 * @returns {Promise<{stories: Story[], failed: string[]}>}
 */
export async function fetchStories(now) {
  const until = now.getTime();
  const since = until - WINDOW_MS;
  const sources = [
    ...FEEDS.map((feed) => ({ name: feed.name, load: () => fetchFeed(feed, since, until) })),
    { name: HACKER_NEWS, load: () => fetchHackerNews(since) },
  ];
  const settled = await Promise.allSettled(sources.map((source) => source.load()));
  /** @type {Map<string, Story>} */
  const stories = new Map();
  const failed = [];
  for (const [index, result] of settled.entries()) {
    const { name } = sources[index];
    if (result.status === 'rejected') {
      failed.push(name);
      console.log(
        JSON.stringify({
          event: 'picks_source_failed',
          source: name,
          error: String(result.reason),
        }),
      );
      continue;
    }
    for (const story of result.value) {
      const key = story.url.replace(/\/$/u, '');
      if (!stories.has(key)) stories.set(key, story);
    }
  }
  if (failed.length === sources.length) throw new PicksError('sources');
  return { stories: [...stories.values()], failed };
}
