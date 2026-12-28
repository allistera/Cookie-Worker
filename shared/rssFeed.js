// Pure RSS 2.0 / RDF 1.0 / Atom parser and URL validation for followed sites
// in The Feed. No network or database I/O.
//
// Feed content is untrusted remote input: URLs are restricted to
// credential-free http(s), plain-text fields have tags stripped and lengths
// bounded, and HTML bodies are bounded before storage and sanitized again in
// the browser inside the sandboxed EmailBody iframe.

import { isPublicHostName } from './safe-https.js';

const MAX_FEED_ITEMS = 50;
const MAX_FEED_URL_LENGTH = 2000;
export const MAX_FEED_TITLE_LENGTH = 200;
const MAX_ITEM_URL_LENGTH = 4000;
const MAX_ITEM_GUID_LENGTH = 1000;
const MAX_ITEM_TITLE_LENGTH = 500;
const MAX_ITEM_AUTHOR_LENGTH = 200;
const MAX_ITEM_SUMMARY_LENGTH = 1000;
const MAX_ITEM_HTML_LENGTH = 100_000;

/**
 * @typedef {object} ParsedFeedItem
 * @property {string} guid
 * @property {string} url
 * @property {string} title
 * @property {string | null} author
 * @property {string} summary
 * @property {string | null} contentHtml
 * @property {Date | null} publishedAt
 */

/**
 * @typedef {object} ParsedFeed
 * @property {string} title
 * @property {string | null} siteUrl
 * @property {ParsedFeedItem[]} items
 */

/**
 * Validates a user-supplied feed subscription URL. Only credential-free
 * HTTPS URLs pointing at a public hostname are accepted, matching
 * shared/safe-https.js.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function validFeedUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_FEED_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (!isPublicHostName(parsed.hostname)) return null;
  return parsed.href.length <= MAX_FEED_URL_LENGTH ? parsed.href : null;
}

/**
 * Normalizes an external link found inside a feed (site homepage or item
 * permalink), resolving relative paths against `baseUrl` when provided.
 *
 * @param {unknown} raw
 * @param {string | null | undefined} baseUrl
 * @param {number} maxLength
 * @returns {string | null}
 */
export function validFeedLink(raw, baseUrl, maxLength = MAX_ITEM_URL_LENGTH) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  return parsed.href.length <= maxLength ? parsed.href : null;
}

/** @param {string} value */
function unwrapCdata(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

/** @param {string} value */
function decodeXmlEntities(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (match, entity) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'amp':
        return '&';
      default: {
        const isHex = entity.startsWith('#x') || entity.startsWith('#X');
        const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match;
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return match;
        }
      }
    }
  });
}

/**
 * Unwraps CDATA and decodes XML entities while keeping HTML markup intact.
 *
 * @param {string} value
 */
function rawXmlContent(value) {
  // Handle CDATA sections verbatim; decode XML entities outside CDATA so
  // escaped HTML (`&lt;p&gt;`) becomes markup without double-unescaping CDATA.
  let out = '';
  let index = 0;
  const pattern = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  for (const match of value.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > index) out += decodeXmlEntities(value.slice(index, start));
    out += match[1];
    index = start + match[0].length;
  }
  if (index < value.length) out += decodeXmlEntities(value.slice(index));
  return out.trim();
}

/** @param {string} value */
function plainText(value) {
  return decodeXmlEntities(unwrapCdata(value))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {string} value @param {number} max */
function clampText(value, max) {
  const clean = value.replaceAll('\0', '').trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

/** @param {string} xml @param {string} tag */
function matchTag(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i'));
}

/** @param {string} xml @param {string} tag */
function matchTagWithAttrs(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i'));
  if (!match) return null;
  return { attrs: match[1] ?? '', body: match[2] ?? '' };
}

/** @param {string} xml @param {string} tag */
function tagPlain(xml, tag) {
  const match = matchTag(xml, tag);
  return match ? plainText(match[1]) : '';
}

/** @param {string} xml @param {string} tag */
function tagRaw(xml, tag) {
  const match = matchTag(xml, tag);
  return match ? rawXmlContent(match[1]) : '';
}

/** @param {string} attrs @param {string} name */
function getAttr(attrs, name) {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? decodeXmlEntities(match[1] ?? match[2] ?? '').trim() : '';
}

/** @param {string} raw */
function parseDate(raw) {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

/**
 * Picks the best HTML body candidate if it looks like markup, plus a plain
 * summary snippet.
 *
 * @param {string} htmlCandidate
 * @param {string} summaryCandidate
 */
function bodyFields(htmlCandidate, summaryCandidate) {
  const cleanedHtml = htmlCandidate.replaceAll('\0', '').trim();
  const hasHtml = cleanedHtml.length > 0 && /<[a-z][\s\S]*>/i.test(cleanedHtml);
  const contentHtml = hasHtml ? clampText(cleanedHtml, MAX_ITEM_HTML_LENGTH) : null;
  const summarySource = summaryCandidate || cleanedHtml;
  const summary = clampText(plainText(summarySource), MAX_ITEM_SUMMARY_LENGTH);
  return { contentHtml, summary };
}

/** @param {string} atomBlock @param {string | null} baseUrl */
function atomLink(atomBlock, baseUrl) {
  const tags = [...atomBlock.matchAll(/<link\b([^>]*?)\/?>/gi)];
  /** @type {string | null} */
  let fallback = null;
  for (const [, attrs] of tags) {
    const href = getAttr(attrs, 'href');
    if (!href) continue;
    const rel = (getAttr(attrs, 'rel') || 'alternate').toLowerCase();
    const resolved = validFeedLink(href, baseUrl, MAX_ITEM_URL_LENGTH);
    if (!resolved) continue;
    if (rel === 'alternate') return resolved;
    if (!fallback) fallback = resolved;
  }
  return fallback;
}

/**
 * Removes child `<item>` / `<entry>` blocks before reading feed-level metadata
 * so the first item's `<title>` or `<link>` is never mistaken for the site's.
 *
 * @param {string} xml
 * @param {'item' | 'entry'} childTag
 */
function withoutChildren(xml, childTag) {
  return xml.replace(new RegExp(`<${childTag}(?:\\s[^>]*)?>[\\s\\S]*?</${childTag}>`, 'gi'), '');
}

/** @param {string} feedUrl */
function hostTitle(feedUrl) {
  try {
    return new URL(feedUrl).hostname.replace(/^www\./i, '');
  } catch {
    return feedUrl;
  }
}

/**
 * Parses an Atom 1.0 feed document.
 *
 * @param {string} xml
 * @param {string} feedUrl
 * @returns {ParsedFeed}
 */
function parseAtom(xml, feedUrl) {
  const feedMatch = matchTag(xml, 'feed');
  const root = feedMatch ? feedMatch[1] : xml;
  const header = withoutChildren(root, 'entry');
  const siteUrl = atomLink(header, feedUrl);
  const baseUrl = siteUrl ?? feedUrl;
  const title =
    clampText(tagPlain(header, 'title'), MAX_FEED_TITLE_LENGTH) ||
    clampText(hostTitle(feedUrl), MAX_FEED_TITLE_LENGTH);

  /** @type {ParsedFeedItem[]} */
  const items = [];
  for (const [, entry] of root.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
    const url = atomLink(entry, baseUrl);
    const itemTitle = clampText(tagPlain(entry, 'title'), MAX_ITEM_TITLE_LENGTH);
    if (!url || !itemTitle) continue;
    const rawId = tagPlain(entry, 'id') || url;
    const guid = clampText(rawId, MAX_ITEM_GUID_LENGTH);
    const authorBlock = matchTag(entry, 'author')?.[1] ?? '';
    const authorName = clampText(
      tagPlain(authorBlock, 'name') || plainText(authorBlock),
      MAX_ITEM_AUTHOR_LENGTH,
    );
    const contentTag = matchTagWithAttrs(entry, 'content');
    const summaryTag = matchTagWithAttrs(entry, 'summary');
    const contentType = contentTag ? getAttr(contentTag.attrs, 'type').toLowerCase() : '';
    const contentRaw = contentTag && contentType !== 'text' ? rawXmlContent(contentTag.body) : '';
    const summaryType = summaryTag ? getAttr(summaryTag.attrs, 'type').toLowerCase() : '';
    const summaryRaw = summaryTag ? rawXmlContent(summaryTag.body) : '';
    const htmlCandidate = contentRaw || (summaryType !== 'text' ? summaryRaw : '');
    const summaryCandidate = summaryRaw || (contentTag ? rawXmlContent(contentTag.body) : '');
    const { contentHtml, summary } = bodyFields(htmlCandidate, summaryCandidate);
    const publishedAt =
      parseDate(tagPlain(entry, 'published')) ?? parseDate(tagPlain(entry, 'updated'));
    items.push({
      guid,
      url,
      title: itemTitle,
      author: authorName || null,
      summary,
      contentHtml,
      publishedAt,
    });
    if (items.length >= MAX_FEED_ITEMS) break;
  }

  return { title, siteUrl, items };
}

/**
 * Parses an RSS 2.0 or RDF/RSS 1.0 feed document.
 *
 * @param {string} xml
 * @param {string} feedUrl
 * @returns {ParsedFeed}
 */
function parseRss(xml, feedUrl) {
  const channel = matchTag(xml, 'channel')?.[1] ?? '';
  const header = withoutChildren(channel, 'item');
  const siteUrl = validFeedLink(tagPlain(header, 'link'), feedUrl, MAX_FEED_URL_LENGTH);
  const baseUrl = siteUrl ?? feedUrl;
  const title =
    clampText(tagPlain(header, 'title'), MAX_FEED_TITLE_LENGTH) ||
    clampText(hostTitle(feedUrl), MAX_FEED_TITLE_LENGTH);

  /** @type {ParsedFeedItem[]} */
  const items = [];
  for (const [, entry] of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const rawLink = tagPlain(entry, 'link');
    const rawGuid = tagPlain(entry, 'guid');
    const url =
      validFeedLink(rawLink, baseUrl, MAX_ITEM_URL_LENGTH) ??
      validFeedLink(rawGuid, baseUrl, MAX_ITEM_URL_LENGTH);
    const itemTitle = clampText(tagPlain(entry, 'title'), MAX_ITEM_TITLE_LENGTH);
    if (!url || !itemTitle) continue;
    const guid = clampText(rawGuid || url, MAX_ITEM_GUID_LENGTH);
    const author = clampText(
      tagPlain(entry, 'dc:creator') || tagPlain(entry, 'author'),
      MAX_ITEM_AUTHOR_LENGTH,
    );
    const encoded = tagRaw(entry, 'content:encoded');
    const description = tagRaw(entry, 'description');
    const { contentHtml, summary } = bodyFields(encoded || description, description);
    const publishedAt =
      parseDate(tagPlain(entry, 'pubDate')) ?? parseDate(tagPlain(entry, 'dc:date'));
    items.push({
      guid,
      url,
      title: itemTitle,
      author: author || null,
      summary,
      contentHtml,
      publishedAt,
    });
    if (items.length >= MAX_FEED_ITEMS) break;
  }

  return { title, siteUrl, items };
}

/**
 * Parses an RSS 2.0, RSS 1.0/RDF, or Atom XML document. Returns null when the
 * document does not look like a supported feed.
 *
 * @param {string} xml
 * @param {string} feedUrl
 * @returns {ParsedFeed | null}
 */
export function parseFeed(xml, feedUrl) {
  if (typeof xml !== 'string') return null;
  const trimmed = xml.trim();
  if (!trimmed) return null;
  if (/<feed(?:\s|>)/i.test(trimmed)) return parseAtom(trimmed, feedUrl);
  if (
    /<rss(?:\s|>)/i.test(trimmed) ||
    /<rdf:RDF(?:\s|>)/i.test(trimmed) ||
    /<channel(?:\s|>)/i.test(trimmed)
  ) {
    return parseRss(trimmed, feedUrl);
  }
  return null;
}
