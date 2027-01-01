import { htmlToText } from '../../../shared/htmlToText.js';
import { requestPublicHttps } from '../../../shared/safe-https.js';

// The readable text of a news article, for its summary. Addresses and markup
// both come from strangers: every address goes through safe-https.js, and the
// markup is read in one forward pass, so no page can make it slow.

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 6000;
// Less text than this is likely a page that its scripts fill in.
const MIN_TEXT_LENGTH = 200;
const SKIPPED = new Set(
  'script style noscript template svg head nav header footer aside form'.split(' '),
);
const BLOCKS = new Set('p div section article li tr br h1 h2 h3 h4 h5 h6'.split(' '));

/** @param {string} html */
function articleText(html) {
  const tagName = /<\/?([a-z][a-z0-9]*)/iy;
  const unclosed = new Set();
  let text = '';
  let position = Math.max(0, html.search(/<(?:article|main)[\s>]/iu));
  while (position < html.length && text.length < MAX_PAGE_BYTES) {
    const open = html.indexOf('<', position);
    if (open === -1) return text + html.slice(position);
    text += html.slice(position, open);
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open);
      if (end === -1) return text;
      position = end + 3;
      continue;
    }
    tagName.lastIndex = open;
    const name = tagName.exec(html)?.[1].toLowerCase();
    if (!name && !/[!?/]/u.test(html[open + 1] ?? '')) {
      // A "<" in the text itself, as in "1 < 2".
      text += '&lt;';
      position = open + 1;
      continue;
    }
    const end = html.indexOf('>', open);
    if (end === -1) return text;
    position = end + 1;
    if (!name) continue;
    if (BLOCKS.has(name)) text += '\n';
    if (html[open + 1] === '/' || !SKIPPED.has(name) || unclosed.has(name)) continue;
    const close = new RegExp(`</${name}[\\s>]`, 'giu');
    close.lastIndex = position;
    const closed = close.exec(html);
    // Searched for once only: a page may repeat an element it never closes.
    if (closed) position = closed.index;
    else unclosed.add(name);
  }
  return text;
}

/**
 * What the page says it is about, for search engines and link previews.
 *
 * @param {string} html
 */
function pageDescription(html) {
  for (const [tag] of html.matchAll(/<meta\s[^<>]*/giu)) {
    if (!/(?:name|property)\s*=\s*["']?(?:og:)?description\b/iu.test(tag)) continue;
    const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(tag);
    if (content) return content[1] ?? content[2];
  }
  return '';
}

/** @param {string} url */
async function fetchArticle(url) {
  const response = await requestPublicHttps(url, {
    headers: { Accept: 'text/html', 'User-Agent': 'cookie-data-enricher' },
    timeoutMs: TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    maxResponseBytes: MAX_PAGE_BYTES,
  });
  const type = response.headers.get('Content-Type') ?? '';
  if (response.status !== 200 || !/^(?:text\/html|application\/xhtml\+xml)\b/iu.test(type)) {
    return '';
  }
  const html = new TextDecoder().decode(response.body ?? undefined);
  const text = htmlToText(articleText(html), { blockBreak: '\n' });
  if (text.length >= MIN_TEXT_LENGTH) return text.slice(0, MAX_TEXT_LENGTH);
  const description = htmlToText(pageDescription(html), { blockBreak: '\n' });
  return [description, text].filter(Boolean).join('\n').slice(0, MAX_TEXT_LENGTH);
}

/**
 * The start of an article's text, or '' when it cannot be read in time.
 *
 * @param {string} url
 * @returns {Promise<string>}
 */
export async function readArticle(url) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  // safe-https.js does not count its address checks in its own timeout.
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, TIMEOUT_MS, '');
  });
  try {
    return await Promise.race([fetchArticle(url).catch(() => ''), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
