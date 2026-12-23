import { describe, expect, it } from 'vitest';

import {
  MAX_BRANCHES,
  hasMailOnlyFilters,
  parseMailQuery,
  planMailQuery,
} from '../src/mailQuery.js';

const NOT_DELETED = 'is_deleted = false';

/** @param {string} raw */
function plan(raw) {
  const result = planMailQuery(raw);
  if (!result.ok) throw new Error(`unexpected error: ${result.error}`);
  return result;
}

/** @param {string} raw */
function errorFor(raw) {
  const result = planMailQuery(raw);
  if (result.ok) throw new Error(`expected an error for ${raw}`);
  return result.error;
}

describe('planMailQuery: plain queries', () => {
  it('keeps words as one query with the deleted-mail exclusion', () => {
    expect(plan('kitchen tile').branches).toMatchObject([
      { q: 'kitchen tile', filter: NOT_DELETED },
    ]);
  });

  it('is empty for blank input or a bare AND', () => {
    expect(plan('   ').empty).toBe(true);
    expect(plan('AND &').empty).toBe(true);
  });

  it('keeps lowercase or/not and syntax-looking words as search words', () => {
    expect(plan('this or that not e-mail C++').branches).toMatchObject([
      { q: 'this or that not e-mail C++', filter: NOT_DELETED },
    ]);
  });

  it('keeps unknown key:value tokens as words and reports them', () => {
    const parsed = parseMailQuery('re:meeting https://example.com');
    expect(parsed).toMatchObject({ ok: true, unknownOperators: ['re:', 'https:'] });
    expect(plan('re:meeting').branches[0].q).toBe('re:meeting');
  });

  it('keeps phrases quoted', () => {
    expect(plan('"quarterly report"').branches[0].q).toBe('"quarterly report"');
  });
});

describe('planMailQuery: operators', () => {
  it.each([
    ['from:alice@x.com', "from_address = 'alice@x.com'"],
    ['sender:alice@x.com', "from_address = 'alice@x.com'"],
    ['to:"Jane Doe"', "to_address = 'Jane Doe'"],
    ["tag:Bob's", "labels = 'Bob\\'s'"],
    ['has:attachment', 'has_attachments = true'],
    ['before:2026-01-31', `sent_at < ${Date.UTC(2026, 0, 31) / 1000}`],
    ['after:2026-01-01', `sent_at >= ${Date.UTC(2026, 0, 1) / 1000}`],
    ['is:starred', 'is_starred = true'],
    ['is:unread', 'is_unread = true'],
    ['is:read', 'is_unread = false'],
    ['larger:5M', 'size_bytes > 5242880'],
    ['larger:500kb', 'size_bytes > 512000'],
    ['smaller:1.5G', 'size_bytes < 1610612736'],
    ['larger:2000', 'size_bytes > 2000'],
    ['filename:PDF', "attachment_terms = 'pdf'"],
    ['filename:"Q3 Report.pdf"', "attachment_terms = 'q3 report.pdf'"],
  ])('%s', (query, expression) => {
    expect(plan(query).branches).toMatchObject([
      { q: '', filter: `${expression} AND ${NOT_DELETED}` },
    ]);
  });

  it('turns in: into the folder filter', () => {
    expect(plan('in:done').branches[0].filter).toBe(
      `(is_deleted = false AND is_archived = true) AND ${NOT_DELETED}`,
    );
  });

  it.each([
    ['has:pdf', 'Only has:attachment is supported.'],
    ['before:2026-02-30', 'before: needs a real date in YYYY-MM-DD format.'],
    ['in:trash', 'in: must be one of all, inbox, sent, spam, snoozed, done.'],
    ['is:important', 'is: must be starred, unread or read.'],
    ['larger:big', 'larger: needs a size such as 500K, 5M or 1G.'],
    ['larger:5T', 'larger: needs a size such as 500K, 5M or 1G.'],
    ['from:', 'from: needs a value.'],
    ['to:"Jane', 'Close the quotation mark in the search query.'],
  ])('rejects %s', (query, error) => {
    expect(errorFor(query)).toBe(error);
  });
});

describe('planMailQuery: combining', () => {
  it('ORs filter-only sides in one filter expression', () => {
    expect(plan('from:a OR from:b').branches).toMatchObject([
      { q: '', filter: `(from_address = 'a' OR from_address = 'b') AND ${NOT_DELETED}` },
    ]);
    expect(plan('from:a | from:b').branches).toEqual(plan('from:a OR from:b').branches);
  });

  it('negates filters with NOT, - and !', () => {
    for (const query of ['NOT tag:News', '-tag:News', '!tag:News']) {
      expect(plan(query).branches[0].filter).toBe(`NOT labels = 'News' AND ${NOT_DELETED}`);
    }
  });

  it('negates words and phrases through the query text', () => {
    expect(plan('invoice -draft NOT "old quote"').branches[0].q).toBe(
      'invoice -draft -"old quote"',
    );
  });

  it('binds NOT tighter than AND, and AND tighter than OR', () => {
    expect(plan('is:unread from:a OR from:b NOT tag:x').branches[0].filter).toBe(
      `((is_unread = true AND from_address = 'a') OR (from_address = 'b' AND NOT labels = 'x')) AND ${NOT_DELETED}`,
    );
  });

  it('groups with parentheses, including a negated group (De Morgan)', () => {
    expect(plan('is:unread (from:a OR from:b) -(tag:x OR tag:y)').branches[0].filter).toBe(
      `(is_unread = true AND (from_address = 'a' OR from_address = 'b') AND (NOT labels = 'x' AND NOT labels = 'y')) AND ${NOT_DELETED}`,
    );
  });

  it('expands OR across free text into branches', () => {
    expect(plan('(invoice OR receipt) from:shop').branches).toMatchObject([
      { q: 'invoice', filter: `from_address = 'shop' AND ${NOT_DELETED}` },
      { q: 'receipt', filter: `from_address = 'shop' AND ${NOT_DELETED}` },
    ]);
  });

  it('expands a negated group of words into OR branches', () => {
    expect(plan('NOT (alpha beta)').branches.map((b) => b.q)).toEqual(['-alpha', '-beta']);
  });

  it('caps the number of branches', () => {
    const words = Array.from({ length: MAX_BRANCHES + 1 }, (_, i) => `w${i}`).join(' OR ');
    expect(errorFor(words)).toBe('This search has too many OR alternatives. Simplify it.');
    expect(errorFor('(a OR b OR c) (d OR e OR f)')).toBe(
      'This search has too many OR alternatives. Simplify it.',
    );
    expect(plan('(a OR b) (c OR d)').branches).toHaveLength(4);
  });

  it.each([
    ['NOT', 'NOT needs a search term after it.'],
    ['invoice NOT', 'NOT needs a search term after it.'],
    ['OR invoice', 'OR needs a search term on both sides.'],
    ['invoice OR', 'OR needs a search term on both sides.'],
    ['a OR OR b', 'OR needs a search term on both sides.'],
    ['(invoice', 'Close the bracket in the search query.'],
    ['invoice)', 'Remove the extra closing bracket.'],
    ['smile :)', 'Remove the extra closing bracket.'],
    ['()', 'Put a search term inside the brackets.'],
    ['""', 'Put some words between the quotation marks.'],
  ])('rejects %s', (query, error) => {
    expect(errorFor(query)).toBe(error);
  });
});

describe('planMailQuery: branch flags', () => {
  it('marks whether a branch has words to rank by and -words', () => {
    expect(plan('invoice').branches[0]).toMatchObject({ positive: true, negated: false });
    expect(plan('invoice -draft').branches[0]).toMatchObject({ positive: true, negated: true });
    expect(plan('-draft').branches[0]).toMatchObject({ positive: false, negated: true });
    expect(plan('from:a').branches[0]).toMatchObject({ positive: false, negated: false });
  });
});

describe('planMailQuery: simple shape for the other search legs', () => {
  it('is the legacy {text, filters} shape for a plain conjunction', () => {
    expect(plan('budget tag:Work is:starred has:attachment').simple).toEqual({
      text: 'budget',
      filters: { tag: 'Work', starred: true, hasAttachment: true },
    });
  });

  it('looks inside brackets around a plain AND', () => {
    expect(plan('(budget tag:Work) is:starred').simple).toEqual({
      text: 'budget',
      filters: { tag: 'Work', starred: true },
    });
  });

  it('accepts a long query of plain words', () => {
    const words = Array.from({ length: 120 }, (_, i) => `w${i}`).join(' ');
    expect(plan(words).branches).toHaveLength(1);
  });

  it.each(['a OR b', '-tag:x', 'is:unread', 'larger:1M', 'filename:pdf', 'tag:a tag:b'])(
    'is null for %s',
    (query) => {
      expect(plan(query).simple).toBeNull();
    },
  );
});

describe('hasMailOnlyFilters', () => {
  it('is false for filters with only tag/starred', () => {
    expect(hasMailOnlyFilters({})).toBe(false);
    expect(hasMailOnlyFilters({ tag: 'Work' })).toBe(false);
    expect(hasMailOnlyFilters({ starred: true })).toBe(false);
    expect(hasMailOnlyFilters({ tag: 'Work', starred: true })).toBe(false);
  });

  it.each([
    ['from', { from: 'bob' }],
    ['to', { to: 'alice' }],
    ['hasAttachment', { hasAttachment: true }],
    ['before', { before: '2026-01-01' }],
    ['after', { after: '2026-01-01' }],
    ['in', { in: 'inbox' }],
  ])('is true when %s is present', (_key, filters) => {
    expect(hasMailOnlyFilters(filters)).toBe(true);
  });

  it('is true when a mail-only operator is combined with tag/starred', () => {
    expect(hasMailOnlyFilters({ tag: 'Work', from: 'bob' })).toBe(true);
  });
});
