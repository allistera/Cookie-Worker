import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readArticle } from '../src/articleText.js';

const PAGE = 'https://news.example/post';

/** @type {Response | Error} */
let page;
/** @type {string[]} */
let addresses;

beforeEach(() => {
  addresses = ['93.184.216.34'];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.has('name')) {
        const data = url.searchParams.get('type') === 'A' ? addresses : [];
        return Response.json({ Status: 0, Answer: data.map((ip) => ({ type: 1, data: ip })) });
      }
      if (page instanceof Error) throw page;
      return page;
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** @param {string} body @param {ResponseInit & {type?: string}} [options] */
const reply = (body, { type = 'text/html; charset=utf-8', ...init } = {}) =>
  new Response(body, { ...init, headers: { 'Content-Type': type } });

describe('readArticle', () => {
  test("returns the page's text without scripts, styles or navigation", async () => {
    page = reply(`<html><head><title>T</title><style>p{}</style></head><body>
      <NAV><a href="/">Home</a></NAV><!-- <p>hidden</p> -->
      <article><h1>Big news</h1><script>if (a < b) track()</script>
      <p>It&#39;s <b>fast</b> &amp; small: 1 < 2.</p><aside>Subscribe</aside></article>
      <footer>Contact</footer></body></html>`);
    await expect(readArticle(PAGE)).resolves.toBe("Big news\nIt's fast & small: 1 < 2.");
  });

  test('reads a page that marks no article', async () => {
    page = reply('<body><div>Just text</div></body>');
    await expect(readArticle(PAGE)).resolves.toBe('Just text');
  });

  test.each([
    `<meta name="description" content="Twenty things &amp; more.">`,
    `<META content='Twenty things &amp; more.' property='og:description' />`,
  ])("adds the page's own description when it has little text: %s", async (meta) => {
    page = reply(`<head>${meta}</head><body><main>Loading</main></body>`);
    await expect(readArticle(PAGE)).resolves.toBe('Twenty things & more.\nLoading');
  });

  test('leaves the description out of a page with enough text', async () => {
    const text = 'word '.repeat(60).trim();
    page = reply(`<head><meta name="description" content="About us"></head><p>${text}</p>`);
    await expect(readArticle(PAGE)).resolves.toBe(text);
  });

  test('returns at most 6000 characters', async () => {
    page = reply(`<p>${'a'.repeat(20_000)}</p>`);
    expect(await readArticle(PAGE)).toHaveLength(6000);
  });

  test('reads only the start of a very large page', async () => {
    page = reply(`<p>Start</p>${'<i></i>'.repeat(300_000)}<p>End</p>`);
    await expect(readArticle(PAGE)).resolves.toBe('Start');
  });

  test.each([
    ['tags that never end', '<nav'],
    ['elements that never close', '<nav>'],
    ['lone angle brackets', '<'],
    ['comments that never close', '<!--'],
    ['descriptions that never close', '<meta name="description" content="'],
  ])('reads a page full of %s quickly', async (_label, part) => {
    page = reply(part.repeat(Math.floor(1_000_000 / part.length)));
    const started = performance.now();
    await readArticle(PAGE);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('returns "" for a PDF', async () => {
    page = reply('%PDF-1.7', { type: 'application/pdf' });
    await expect(readArticle(PAGE)).resolves.toBe('');
  });

  test('returns "" for a 403', async () => {
    page = reply('<p>Forbidden</p>', { status: 403 });
    await expect(readArticle(PAGE)).resolves.toBe('');
  });

  test('returns "" when the address is not public', async () => {
    addresses = ['10.0.0.1'];
    page = reply('<p>Internal</p>');
    await expect(readArticle(PAGE)).resolves.toBe('');
  });

  test('returns "" when the site cannot be reached', async () => {
    page = new Error('refused');
    await expect(readArticle(PAGE)).resolves.toBe('');
  });

  test('gives up after 10 seconds, redirects and address checks included', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined)),
    );
    const result = readArticle(PAGE);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('');
  });
});
