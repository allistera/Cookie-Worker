// The mail search language: words, "phrases" and operators, combined with
// OR (also |), NOT (also a leading - or !), and parentheses. Terms next to
// each other mean AND (the word AND and & are accepted and ignored). NOT
// binds tightest, then AND, then OR, as in task filters
// (cookie-web-tasks/src/tasks/taskFilterQuery.js). Only uppercase OR / NOT
// are operators: "or" and "not" are search words.
//
//   from:alice  sender:alice  to:"Jane Doe"  tag:Work  has:attachment
//   before:2026-01-31  after:2026-01-01  in:inbox
//   is:starred  is:unread  is:read
//   larger:5M  smaller:500K        whole-message size, 1024-based units
//   filename:pdf  filename:invoice  filename:"Q3 report.pdf"
//
// parseMailQuery builds a tree; compileMailQuery turns it into Meilisearch
// requests on the messages index. A subtree with no free text becomes one
// filter expression. Free text can't be ORed inside one Meilisearch query
// (it only supports -word negation), so an OR whose sides carry text is
// expanded into branches, each one query, run together as a federated
// multi-search: Meilisearch merges a message matched by several branches
// into a single hit.
//
// Unknown key:value tokens (re:meeting, a URL) stay search words. A known
// operator with a bad value, or broken structure, is an error rather than
// silently becoming search words, so a query never looks like it filters
// when it doesn't.
//
// Cookie-Web mirrors the parser in scripts/localApi/mailQuery.js for its dev
// and e2e search fixture; keep the two alike.

import { escapeFilter, folderFilterParts } from '../../../shared/meili.js';

export const MAX_BRANCHES = 8;
const MAX_DEPTH = 20;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SIZE_RE = /^(\d+(?:\.\d+)?)(b|kb?|mb?|gb?)?$/i;
const UNITS = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const MAX_SIZE = 1024 ** 4;
const MAIL_FOLDERS = ['all', 'inbox', 'sent', 'spam', 'snoozed', 'done'];
const OPERATOR_KEYS = new Set([
  'from',
  'sender',
  'to',
  'tag',
  'has',
  'before',
  'after',
  'in',
  'is',
  'larger',
  'smaller',
  'filename',
]);
// The keys parseFederatedSearchQuery understood; only these may appear in
// compileMailQuery's `simple` shape.
const LEGACY_KEYS = new Set(['from', 'to', 'tag', 'has', 'before', 'after', 'in', 'starred']);

/**
 * @typedef {{type: 'text', value: string, phrase: boolean}} TextLeaf
 * @typedef {{type: 'filter', key: string, value: any}} FilterLeaf
 * @typedef {TextLeaf | FilterLeaf | {type: 'and' | 'or', children: Node[]} | {type: 'not', child: Node}} Node
 */

class QueryError extends Error {}

/** @param {string} raw */
function tokenize(raw) {
  /** @type {({kind: 'lparen' | 'rparen' | 'or' | 'not'} | {kind: 'term', raw: string})[]} */
  const tokens = [];
  let i = 0;
  while (i < raw.length) {
    const char = raw[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === '(' || char === ')') {
      tokens.push({ kind: char === '(' ? 'lparen' : 'rparen' });
      i++;
      continue;
    }
    if (char === '|') {
      tokens.push({ kind: 'or' });
      i++;
      continue;
    }
    if (char === '&') {
      i++;
      continue;
    }
    // A leading - or ! negates what follows it, when something follows.
    if ((char === '-' || char === '!') && i + 1 < raw.length && !/[\s)|&]/.test(raw[i + 1])) {
      tokens.push({ kind: 'not' });
      i++;
      continue;
    }
    let term = '';
    let quoted = false;
    while (i < raw.length) {
      const c = raw[i];
      if (c === '"') quoted = !quoted;
      else if (!quoted && (/\s/.test(c) || c === '(' || c === ')' || c === '|')) break;
      term += c;
      i++;
    }
    if (quoted) throw new QueryError('Close the quotation mark in the search query.');
    if (term === 'OR') tokens.push({ kind: 'or' });
    else if (term === 'NOT') tokens.push({ kind: 'not' });
    else if (term !== 'AND') tokens.push({ kind: 'term', raw: term });
  }
  return tokens;
}

/** @param {string} value */
function realDate(value) {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * @param {string} raw
 * @param {string[]} unknownOperators
 * @returns {TextLeaf | FilterLeaf}
 */
function leafFor(raw, unknownOperators) {
  const operator = /^([a-z][\w-]*):(.*)$/is.exec(raw);
  if (!operator || !OPERATOR_KEYS.has(operator[1].toLowerCase())) {
    if (operator) unknownOperators.push(`${operator[1].toLowerCase()}:`);
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      const value = raw.slice(1, -1).trim();
      if (!value) throw new QueryError('Put some words between the quotation marks.');
      return { type: 'text', value, phrase: true };
    }
    if (raw.includes('"'))
      throw new QueryError('Use quotation marks around a whole phrase or an operator value.');
    return { type: 'text', value: raw, phrase: false };
  }

  const key = operator[1].toLowerCase();
  const rawValue = operator[2];
  if (rawValue.includes('"') && !/^"[^"]*"$/.test(rawValue))
    throw new QueryError(`Use quotation marks around the whole ${key}: value.`);
  const value = (rawValue.startsWith('"') ? rawValue.slice(1, -1) : rawValue).trim();
  if (!value) throw new QueryError(`${key}: needs a value.`);
  const lower = value.toLowerCase();

  switch (key) {
    case 'from':
    case 'sender':
      return { type: 'filter', key: 'from', value };
    case 'to':
    case 'tag':
      return { type: 'filter', key, value };
    case 'has':
      if (!/^attachments?$/.test(lower)) throw new QueryError('Only has:attachment is supported.');
      return { type: 'filter', key: 'has', value: true };
    case 'before':
    case 'after':
      if (!realDate(value)) throw new QueryError(`${key}: needs a real date in YYYY-MM-DD format.`);
      return { type: 'filter', key, value };
    case 'in':
      if (!MAIL_FOLDERS.includes(lower))
        throw new QueryError(`in: must be one of ${MAIL_FOLDERS.join(', ')}.`);
      return { type: 'filter', key: 'in', value: lower };
    case 'is':
      if (lower === 'starred') return { type: 'filter', key: 'starred', value: true };
      if (lower === 'unread') return { type: 'filter', key: 'unread', value: true };
      if (lower === 'read') return { type: 'filter', key: 'unread', value: false };
      throw new QueryError('is: must be starred, unread or read.');
    case 'larger':
    case 'smaller': {
      const size = SIZE_RE.exec(value);
      const bytes = size
        ? Math.round(Number(size[1]) * UNITS[(size[2] || 'b')[0].toLowerCase()])
        : NaN;
      if (!Number.isSafeInteger(bytes) || bytes > MAX_SIZE)
        throw new QueryError(`${key}: needs a size such as 500K, 5M or 1G.`);
      return { type: 'filter', key, value: bytes };
    }
    default: // filename
      return { type: 'filter', key: 'filename', value: lower };
  }
}

/**
 * Parses a raw query. `ast` is null when the query holds nothing to search
 * for (blank, or only AND/&). `unknownOperators` lists key: prefixes that
 * were kept as search words, for saved views to refuse.
 *
 * @param {string} raw
 * @returns {{ok: true, ast: Node | null, unknownOperators: string[]} | {ok: false, error: string}}
 */
export function parseMailQuery(raw) {
  /** @type {string[]} */
  const unknownOperators = [];
  try {
    const tokens = tokenize(raw);
    let pos = 0;
    let depth = 0;

    /** @returns {Node} */
    const parseOr = () => {
      const children = [parseAnd()];
      while (tokens[pos]?.kind === 'or') {
        pos++;
        if (!tokens[pos] || tokens[pos].kind === 'or' || tokens[pos].kind === 'rparen')
          throw new QueryError('OR needs a search term on both sides.');
        children.push(parseAnd());
      }
      return children.length === 1 ? children[0] : { type: 'or', children };
    };
    /** @returns {Node} */
    const parseAnd = () => {
      const children = [];
      while (pos < tokens.length && tokens[pos].kind !== 'or' && tokens[pos].kind !== 'rparen')
        children.push(parseUnary());
      if (!children.length) {
        if (tokens[pos]?.kind === 'or')
          throw new QueryError('OR needs a search term on both sides.');
        if (tokens[pos]?.kind === 'rparen' && depth > 0)
          throw new QueryError('Put a search term inside the brackets.');
        throw new QueryError('Remove the extra closing bracket.');
      }
      return children.length === 1 ? children[0] : { type: 'and', children };
    };
    /** @returns {Node} */
    const parseUnary = () => {
      const token = tokens[pos];
      if (token.kind === 'not') {
        pos++;
        if (!tokens[pos] || tokens[pos].kind === 'or' || tokens[pos].kind === 'rparen')
          throw new QueryError('NOT needs a search term after it.');
        return { type: 'not', child: parseUnary() };
      }
      if (token.kind === 'lparen') {
        pos++;
        if (++depth > MAX_DEPTH) throw new QueryError('Use fewer nested brackets.');
        if (tokens[pos]?.kind === 'rparen')
          throw new QueryError('Put a search term inside the brackets.');
        const inner = parseOr();
        if (tokens[pos]?.kind !== 'rparen')
          throw new QueryError('Close the bracket in the search query.');
        pos++;
        depth--;
        return inner;
      }
      pos++;
      return leafFor(/** @type {{raw: string}} */ (token).raw, unknownOperators);
    };

    if (!tokens.length) return { ok: true, ast: null, unknownOperators };
    const ast = parseOr();
    if (pos < tokens.length) throw new QueryError('Remove the extra closing bracket.');
    return { ok: true, ast, unknownOperators };
  } catch (error) {
    if (error instanceof QueryError) return { ok: false, error: error.message };
    throw error;
  }
}

/**
 * Pushes NOT down to the leaves (De Morgan), so each leaf carries its own
 * negation and no NOT wraps a group.
 * @param {Node} node
 * @param {boolean} negate
 * @returns {any}
 */
function toNegationNormalForm(node, negate = false) {
  if (node.type === 'not') return toNegationNormalForm(node.child, !negate);
  if (node.type === 'and' || node.type === 'or') {
    const type = negate ? (node.type === 'and' ? 'or' : 'and') : node.type;
    return { type, children: node.children.map((child) => toNegationNormalForm(child, negate)) };
  }
  return { ...node, negated: negate };
}

/** @param {any} node @returns {boolean} */
function hasText(node) {
  if (node.type === 'text') return true;
  return Boolean(node.children?.some(hasText));
}

/** @param {any} leaf one filter leaf, ignoring negation */
function leafFilter(leaf) {
  const value = leaf.value;
  switch (leaf.key) {
    case 'from':
      return `from_address = '${escapeFilter(value)}'`;
    case 'to':
      return `to_address = '${escapeFilter(value)}'`;
    case 'tag':
      return `labels = '${escapeFilter(value)}'`;
    case 'has':
      return 'has_attachments = true';
    case 'before':
      return `sent_at < ${Math.floor(Date.parse(value) / 1000)}`;
    case 'after':
      return `sent_at >= ${Math.floor(Date.parse(value) / 1000)}`;
    case 'in':
      return `(${folderFilterParts(value).join(' AND ')})`;
    case 'starred':
      return 'is_starred = true';
    case 'unread':
      return `is_unread = ${value}`;
    case 'larger':
      return `size_bytes > ${value}`;
    case 'smaller':
      return `size_bytes < ${value}`;
    default:
      return `attachment_terms = '${escapeFilter(value)}'`;
  }
}

/** @param {any} node a text-free subtree in negation normal form */
function filterExpression(node) {
  if (node.type === 'filter') {
    const expression = leafFilter(node);
    return node.negated ? `NOT ${expression}` : expression;
  }
  const joiner = node.type === 'and' ? ' AND ' : ' OR ';
  return `(${node.children.map(filterExpression).join(joiner)})`;
}

/** @param {any} leaf */
function textFor(leaf) {
  const text = leaf.phrase ? `"${leaf.value}"` : leaf.value;
  return leaf.negated ? `-${text}` : text;
}

/**
 * @param {any} node in negation normal form
 * @returns {{text: string[], filter: string[]}[]}
 */
function branchesFor(node) {
  if (!hasText(node)) return [{ text: [], filter: [filterExpression(node)] }];
  if (node.type === 'text') return [{ text: [textFor(node)], filter: [] }];
  const parts = node.children.map(branchesFor);
  if (node.type === 'or') {
    const all = parts.flat();
    if (all.length > MAX_BRANCHES) throw new QueryError(TOO_MANY);
    return all;
  }
  let product = [{ text: [], filter: [] }];
  for (const options of parts) {
    if (product.length * options.length > MAX_BRANCHES) throw new QueryError(TOO_MANY);
    product = product.flatMap((left) =>
      options.map((right) => ({
        text: [...left.text, ...right.text],
        filter: [...left.filter, ...right.filter],
      })),
    );
  }
  return product;
}

const TOO_MANY = 'This search has too many OR alternatives. Simplify it.';

/**
 * The legacy {text, filters} shape for a plain conjunction of positive
 * terms the old parser understood, so legs other than mail keep behaving
 * exactly as before. null for anything else.
 * @param {Node} ast
 */
function legacyQuery(ast) {
  // Brackets around part of a plain AND make a nested and node; flatten it.
  /** @type {(node: Node) => Node[]} */
  const flatten = (node) => (node.type === 'and' ? node.children.flatMap(flatten) : [node]);
  const leaves = flatten(ast);
  /** @type {Record<string, any>} */
  const filters = {};
  const text = [];
  for (const leaf of leaves) {
    if (leaf.type === 'text') text.push(leaf.phrase ? `"${leaf.value}"` : leaf.value);
    else if (leaf.type === 'filter' && LEGACY_KEYS.has(leaf.key)) {
      const key = leaf.key === 'has' ? 'hasAttachment' : leaf.key;
      if (key in filters) return null;
      filters[key] = leaf.value;
    } else return null;
  }
  return { text: text.join(' '), filters };
}

/**
 * @param {Node} ast from parseMailQuery
 * @returns {{ok: true, branches: {q: string, filter: string, positive: boolean, negated: boolean}[], simple: {text: string, filters: Record<string, any>} | null}
 *   | {ok: false, error: string}}
 */
export function compileMailQuery(ast) {
  try {
    // positive: the branch has words to rank by. negated: it has -words,
    // which semantic matching ignores, so such a branch runs keyword-only.
    const branches = branchesFor(toNegationNormalForm(ast)).map((branch) => ({
      q: branch.text.join(' '),
      filter: [...branch.filter, 'is_deleted = false'].join(' AND '),
      positive: branch.text.some((text) => !text.startsWith('-')),
      negated: branch.text.some((text) => text.startsWith('-')),
    }));
    return { ok: true, branches, simple: legacyQuery(ast) };
  } catch (error) {
    if (error instanceof QueryError) return { ok: false, error: error.message };
    throw error;
  }
}

/**
 * @typedef {{q: string, filter: string, positive: boolean, negated: boolean}} MailBranch
 * @typedef {{ok: true, empty: boolean, branches: MailBranch[], simple: {text: string, filters: Record<string, any>} | null}
 *   | {ok: false, error: string}} MailQueryPlan
 */

/**
 * parseMailQuery then compileMailQuery. `empty` when there is nothing to
 * search for.
 * @param {string} raw
 * @returns {MailQueryPlan}
 */
export function planMailQuery(raw) {
  const parsed = parseMailQuery(raw);
  if (!parsed.ok) return parsed;
  if (!parsed.ast) return { ok: true, empty: true, branches: [], simple: null };
  const compiled = compileMailQuery(parsed.ast);
  return compiled.ok ? { ...compiled, empty: false } : compiled;
}

// Filters meaningful only to mail — a document has no sender, recipients,
// attachments, sent date, or folder. When scope=all sees one of these in planMailQuery's `simple` shape, the
// documents leg of the federated query is dropped entirely rather than run
// with the operator silently ignored (which would just return every
// document as if the operator weren't there).
const MAIL_ONLY_FILTER_KEYS = ['from', 'to', 'hasAttachment', 'before', 'after', 'in'];

/** @param {Record<string, any>} filters */
export function hasMailOnlyFilters(filters) {
  return MAIL_ONLY_FILTER_KEYS.some((key) => key in filters);
}
