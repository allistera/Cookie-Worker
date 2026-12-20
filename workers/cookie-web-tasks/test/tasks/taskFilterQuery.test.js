import { describe, expect, it } from 'vitest';

import {
  MAX_QUERY_LENGTH,
  filterQueryTerms,
  parseTaskFilterQuery,
  projectsForTerm,
  taskQuerySql,
} from '../../src/tasks/taskFilterQuery.js';

const DATE = '2026-10-14';
const WORK = '22222222-2222-4222-8222-222222222222';
const CLIENTS = '33333333-3333-4333-8333-333333333333';
const ACME = '44444444-4444-4444-8444-444444444444';
const HOME = '55555555-5555-4555-8555-555555555555';
const PROJECTS = [
  { id: ACME, name: 'Acme', parentId: CLIENTS },
  { id: CLIENTS, name: 'Clients', parentId: WORK },
  { id: WORK, name: 'Work', parentId: null },
  { id: HOME, name: 'Home  Renovation', parentId: null },
];

/** A fragment is a plain object here; render flattens the nesting. */
const sql = /** @type {any} */ (
  (/** @type {TemplateStringsArray} */ strings, /** @type {unknown[]} */ ...values) => ({
    text: strings.join('?'),
    values,
  })
);

/** @param {any} fragment */
function render(fragment) {
  /** @type {unknown[]} */
  const params = [];
  /** @param {any} node */
  const walk = (node) => {
    const parts = node.text.split('?');
    let out = parts[0];
    node.values.forEach((/** @type {any} */ value, /** @type {number} */ index) => {
      if (value && typeof value === 'object' && 'text' in value) out += walk(value);
      else {
        params.push(value);
        out += '?';
      }
      out += parts[index + 1];
    });
    return out;
  };
  return { text: walk(fragment), params };
}

/** @param {string} query */
function ast(query) {
  const parsed = parseTaskFilterQuery(query);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.ast;
}

/** The tree without the terms' places in the text. @param {any} node @returns {any} */
function withoutSpans(node) {
  if (node.type === 'and' || node.type === 'or') {
    return { type: node.type, left: withoutSpans(node.left), right: withoutSpans(node.right) };
  }
  if (node.type === 'not') return { type: 'not', node: withoutSpans(node.node) };
  const term = { ...node };
  delete term.start;
  delete term.end;
  return term;
}

/** @param {string} query */
function compile(query) {
  return render(taskQuerySql(sql, ast(query), DATE, PROJECTS));
}

describe('parseTaskFilterQuery', () => {
  it.each([
    ['p1', { type: 'priority', value: 1 }],
    ['P4', { type: 'priority', value: 4 }],
    ['no priority', { type: 'priority', value: 4 }],
    ['today', { type: 'due', value: 'today' }],
    ['Tomorrow', { type: 'due', value: 'tomorrow' }],
    ['overdue', { type: 'due', value: 'overdue' }],
    ['od', { type: 'due', value: 'overdue' }],
    ['no date', { type: 'due', value: 'none' }],
    ['No   Due Date', { type: 'due', value: 'none' }],
    ['7 days', { type: 'days', count: 7 }],
    ['next 1 day', { type: 'days', count: 1 }],
    ['due before: 2026-12-24', { type: 'date', op: 'before', date: '2026-12-24' }],
    ['due after:tomorrow', { type: 'date', op: 'after', date: 'tomorrow' }],
    ['due: yesterday', { type: 'date', op: 'on', date: 'yesterday' }],
    ['date: 2028-02-29', { type: 'date', op: 'on', date: '2028-02-29' }],
    ['recurring', { type: 'recurring' }],
    ['subtask', { type: 'subtask' }],
    ['no label', { type: 'nolabel' }],
    ['#Work', { type: 'project', name: 'Work', deep: false }],
    ['##Home  Renovation', { type: 'project', name: 'Home Renovation', deep: true }],
    ['%Errand', { type: 'label', name: 'errand' }],
    ['@errand', { type: 'label', name: 'errand' }],
    ['search: Buy milk', { type: 'search', text: 'Buy milk' }],
    ['Search:milk', { type: 'search', text: 'milk' }],
  ])('reads the term %s', (query, term) => {
    expect(withoutSpans(ast(query))).toEqual(term);
  });

  it('binds ! tighter than &, and & tighter than |', () => {
    expect(withoutSpans(ast('p1 | today & !%waiting'))).toEqual({
      type: 'or',
      left: { type: 'priority', value: 1 },
      right: {
        type: 'and',
        left: { type: 'due', value: 'today' },
        right: { type: 'not', node: { type: 'label', name: 'waiting' } },
      },
    });
  });

  it('lets parentheses regroup, and ! take a whole group', () => {
    expect(withoutSpans(ast('!(p1 | overdue) & ##Work'))).toEqual({
      type: 'and',
      left: {
        type: 'not',
        node: {
          type: 'or',
          left: { type: 'priority', value: 1 },
          right: { type: 'due', value: 'overdue' },
        },
      },
      right: { type: 'project', name: 'Work', deep: true },
    });
  });

  it('joins a run of the same operator left to right', () => {
    expect(withoutSpans(ast('p1 & p2 & p3'))).toEqual({
      type: 'and',
      left: {
        type: 'and',
        left: { type: 'priority', value: 1 },
        right: { type: 'priority', value: 2 },
      },
      right: { type: 'priority', value: 3 },
    });
  });

  it('takes a backslashed operator, and parentheses that pair up, as part of a term', () => {
    expect(withoutSpans(ast('#R\\&D | search: call (mum) | (search: a\\) b)'))).toEqual({
      type: 'or',
      left: {
        type: 'or',
        left: { type: 'project', name: 'R&D', deep: false },
        right: { type: 'search', text: 'call (mum)' },
      },
      right: { type: 'search', text: 'a) b' },
    });
  });

  it('records where each term sits in the text', () => {
    const query = ' ( p1 |  %errand ) & search: milk ';
    expect(filterQueryTerms(ast(query)).map((term) => query.slice(term.start, term.end))).toEqual([
      'p1',
      '%errand',
      'search: milk',
    ]);
  });

  it.each([
    ['', 'Write a filter query.'],
    ['   ', 'Write a filter query.'],
    [42, 'Write a filter query.'],
    ['p5', '“p5” is not a filter term.'],
    ['urgent', '“urgent” is not a filter term.'],
    ['p1 p2', '“p1 p2” is not a filter term.'],
    ['p1 &', 'The query stops where a term should follow.'],
    ['& p1', 'A term should come before “&”.'],
    ['p1 | | p2', 'A term should come before “|”.'],
    ['()', 'A term should come before “)”.'],
    ['(p1 | p2', 'A “(” is never closed.'],
    ['p1)', 'A “)” has no “(” to close.'],
    ['0 days', '“0 days” needs a number of days from 1 to 365.'],
    ['next 400 days', '“next 400 days” needs a number of days from 1 to 365.'],
    [
      'due before: Friday',
      '“due before: Friday” needs a date written YYYY-MM-DD, or today, tomorrow or yesterday.',
    ],
    [
      'due: 2026-02-30',
      '“due: 2026-02-30” needs a date written YYYY-MM-DD, or today, tomorrow or yesterday.',
    ],
    ['#', 'Name a project after #, as in #Work or ##Work.'],
    ['###Work', 'Name a project after #, as in #Work or ##Work.'],
    ['%', 'Name a label after %, as in %errand: 1–40 characters without spaces, @ or #.'],
    ['%two words', 'Name a label after %, as in %errand: 1–40 characters without spaces, @ or #.'],
    ['search:', 'Say what to look for after search:, as in search: milk.'],
    [`search: ${'x'.repeat(101)}`, 'Search for at most 100 characters.'],
    ['p1 &'.repeat(200), `Keep a filter query to ${MAX_QUERY_LENGTH} characters.`],
    [Array.from({ length: 41 }, () => 'p1').join('|'), 'Use at most 40 terms in a query.'],
    [`${'('.repeat(25)}p1${')'.repeat(25)}`, 'This query is nested too deeply.'],
    [`${'!'.repeat(25)}p1`, 'This query is nested too deeply.'],
  ])('refuses %j', (query, error) => {
    expect(parseTaskFilterQuery(query)).toEqual({ error });
  });
});

describe('projectsForTerm', () => {
  it('finds a project by name, case and spacing aside', () => {
    expect(projectsForTerm({ name: 'home renovation', deep: false }, PROJECTS)).toEqual({
      inbox: false,
      ids: [HOME],
    });
  });

  it('keeps to the named project for # and reaches every level beneath it for ##', () => {
    expect(projectsForTerm({ name: 'Work', deep: false }, PROJECTS).ids).toEqual([WORK]);
    expect(projectsForTerm({ name: 'Work', deep: true }, PROJECTS).ids.sort()).toEqual(
      [WORK, CLIENTS, ACME].sort(),
    );
  });

  it('takes every project of a shared name', () => {
    const twins = [...PROJECTS, { id: 'other', name: 'work', parentId: HOME }];
    expect(projectsForTerm({ name: 'Work', deep: false }, twins).ids).toEqual([WORK, 'other']);
  });

  it('reads Inbox as the tasks with no project, and an unknown name as none', () => {
    expect(projectsForTerm({ name: 'Inbox', deep: true }, PROJECTS)).toEqual({
      inbox: true,
      ids: [],
    });
    expect(projectsForTerm({ name: 'Nowhere', deep: true }, PROJECTS)).toEqual({
      inbox: false,
      ids: [],
    });
  });
});

describe('taskQuerySql', () => {
  it.each([
    ['p2', '(t.priority = ?)', [2]],
    ['overdue', '(COALESCE(t.due_date < ?::date, false))', [DATE]],
    ['today', '(COALESCE(t.due_date = ?::date, false))', [DATE]],
    ['tomorrow', '(COALESCE(t.due_date = ?::date + 1, false))', [DATE]],
    ['no date', '(t.due_date IS NULL)', []],
    [
      '7 days',
      '(COALESCE(t.due_date >= ?::date AND t.due_date < ?::date + ?::int, false))',
      [DATE, DATE, 7],
    ],
    ['due before: 2026-12-24', '(COALESCE(t.due_date < ?::date, false))', ['2026-12-24']],
    ['due after: tomorrow', '(COALESCE(t.due_date > ?::date + 1, false))', [DATE]],
    ['due: yesterday', '(COALESCE(t.due_date = ?::date - 1, false))', [DATE]],
    ['recurring', '(t.recurrence IS NOT NULL)', []],
    ['subtask', '(t.parent_id IS NOT NULL)', []],
    ['%errand', '(t.labels @> ARRAY[?]::text[])', ['errand']],
    ['no label', '(COALESCE(cardinality(t.labels), 0) = 0)', []],
    ['search: Milk', '(strpos(lower(t.content), lower(?)) > 0)', ['Milk']],
    ['#Work', '(COALESCE(t.project_id = ANY(?::uuid[]), false))', [[WORK]]],
    ['#Inbox', '(t.project_id IS NULL)', []],
    ['#Nowhere', '(false)', []],
  ])('writes %s so that it answers true or false, never null', (query, text, params) => {
    expect(compile(query)).toEqual({ text, params });
  });

  it('reaches sub-projects for ##, and a project called Inbox beside the Inbox itself', () => {
    const deep = compile('##Work');
    expect(deep.text).toBe('(COALESCE(t.project_id = ANY(?::uuid[]), false))');
    expect(/** @type {string[]} */ (deep.params[0]).sort()).toEqual([WORK, CLIENTS, ACME].sort());

    const inbox = render(
      taskQuerySql(sql, ast('#inbox'), DATE, [{ id: HOME, name: 'Inbox', parentId: null }]),
    );
    expect(inbox).toEqual({
      text: '((t.project_id IS NULL OR COALESCE(t.project_id = ANY(?::uuid[]), false)))',
      params: [[HOME]],
    });
  });

  it('keeps the grouping of the query in the SQL', () => {
    expect(compile('(p1 | overdue) & !%waiting')).toEqual({
      text:
        '(((t.priority = ?) OR (COALESCE(t.due_date < ?::date, false))) AND ' +
        '(NOT (t.labels @> ARRAY[?]::text[])))',
      params: [1, DATE, 'waiting'],
    });
  });
});
