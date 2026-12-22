// Cookie in-app links inside document HTML. Documents link to Cookie items
// with plain anchors whose href is a relative in-app URL. This parser decides
// which relative hrefs the sanitiser keeps and which links get indexed, so it
// is deliberately strict: one anchored regex per shape, no URL constructor
// (a base URL is what lets `//evil.com` through), query keys exactly as
// listed and in the listed order, and no fragment.

export const MAX_DOCUMENT_LINKS = 500;

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
// What encodeURIComponent can produce, so `&`, `#`, `+`, `/` and `=` never
// appear unescaped in an id.
const ENCODED_ID = "[A-Za-z0-9\\-_.!~*'()%]+";
const DOCUMENT = new RegExp(`^/documents/(${UUID})$`);
const FILE = new RegExp(`^/documents/file/(${UUID})$`);
// Files open in the preview route. They are separate from the four kinds of
// targets in the document_links index.
/** @param {string} href */
export function documentFileId(href) {
  return FILE.exec(href)?.[1].toLowerCase() ?? null;
}

const EMAIL = new RegExp(`^/inbox\\?open=(${UUID})$`);
const TASK = new RegExp(`^/tasks\\?task=(${ENCODED_ID})$`);
const EVENT = new RegExp(`^/calendar\\?date=(\\d{4}-\\d{2}-\\d{2})&event=(${ENCODED_ID})$`);
// Whitespace, control characters and the characters that could break out of
// an attribute, a path or markup.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_ID_CHARS = /[\s\u0000-\u001f\u007f-\u009f/\\<>"'`]/;

// Enough named references to read a URL scheme; anything else stays encoded
// and so cannot pass a scheme check.
/** @type {Record<string, string>} */
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
  nbsp: ' ',
};

/** @param {string} value */
export function decodeEntities(value) {
  return value.replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]*));?/gi,
    (match, hex, decimal, name) => {
      if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
      const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(decimal, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�';
    },
  );
}

/** @param {string} raw @returns {string | null} */
function decodeId(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (id.length < 1 || id.length > 512 || FORBIDDEN_ID_CHARS.test(id)) return null;
  return id;
}

/** @param {string} date */
function isRealDate(date) {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/**
 * @typedef {{ type: 'document' | 'email' | 'task' | 'event', id: string, date: string | null }} CookieLink
 */

/**
 * Reads a Cookie in-app href (already entity-decoded). Returns null for
 * anything else: absolute URLs, protocol-relative URLs, extra path segments,
 * extra or reordered query keys, fragments, malformed ids.
 *
 * @param {string} href
 * @returns {CookieLink | null}
 */
export function parseCookieLink(href) {
  if (String(href) !== href) return null;
  let match = DOCUMENT.exec(href);
  if (match) return { type: 'document', id: match[1].toLowerCase(), date: null };
  match = EMAIL.exec(href);
  if (match) return { type: 'email', id: match[1].toLowerCase(), date: null };
  match = TASK.exec(href);
  if (match) {
    const id = decodeId(match[1]);
    return id === null ? null : { type: 'task', id, date: null };
  }
  match = EVENT.exec(href);
  if (match) {
    const id = decodeId(match[2]);
    if (id === null || !isRealDate(match[1])) return null;
    return { type: 'event', id, date: match[1] };
  }
  return null;
}

// Stored text has been through the sanitiser, which writes `<a href="...">`
// with nothing else on the tag; anything looser is not indexed.
const ANCHOR = /<a href="([^"]*)"/g;

/** @param {string} text @returns {CookieLink[]} */
function linksInText(text) {
  const found = [];
  for (const match of text.matchAll(ANCHOR)) {
    const link = parseCookieLink(decodeEntities(match[1]));
    if (link) found.push(link);
  }
  return found;
}

/**
 * Cookie links in a document's blocks: paragraph and header text and list
 * items at every depth. Other block types (code, table, kanban, excalidraw)
 * are ignored. Deduped on type and id, in order of first appearance, and
 * capped at MAX_DOCUMENT_LINKS. A link to `excludeDocumentId` is skipped
 * before the cap applies, so a self-link never costs another link its place.
 *
 * @param {unknown[]} blocks
 * @param {{ excludeDocumentId?: string }} [options]
 * @returns {CookieLink[]}
 */
export function extractDocumentLinks(blocks, { excludeDocumentId } = {}) {
  const excluded = excludeDocumentId?.toLowerCase();
  /** @type {Map<string, CookieLink>} */
  const links = new Map();
  /** @param {unknown} text */
  const add = (text) => {
    if (String(text) !== text) return;
    for (const link of linksInText(/** @type {string} */ (text))) {
      if (link.type === 'document' && link.id === excluded) continue;
      if (links.size >= MAX_DOCUMENT_LINKS) return;
      const key = `${link.type}\u0000${link.id}`;
      if (!links.has(key)) links.set(key, link);
    }
  };
  if (!Array.isArray(blocks)) return [];
  for (const block of /** @type {any[]} */ (blocks)) {
    const data = block?.data;
    if (Object(data) !== data) continue;
    if (block.type === 'paragraph' || block.type === 'header') {
      add(data.text);
    } else if (block.type === 'list' && Array.isArray(data.items)) {
      // Iterative so a deeply nested list cannot overflow the stack; items
      // are pushed in reverse so they are read in document order.
      const stack = [...data.items].reverse();
      while (stack.length) {
        const item = stack.pop();
        if (String(item) === item) {
          add(item);
        } else if (Object(item) === item) {
          add(item.content);
          add(item.text);
          if (Array.isArray(item.items)) stack.push(...[...item.items].reverse());
        }
      }
    }
    if (links.size >= MAX_DOCUMENT_LINKS) break;
  }
  return [...links.values()];
}
