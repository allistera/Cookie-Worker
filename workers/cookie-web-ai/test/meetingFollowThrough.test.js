import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  handleMeetingFollowThrough,
  listedDecisions,
  notesFromDocument,
  notesText,
  suggestions,
} from '../src/meetingFollowThrough.js';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const DOC_ID = '11111111-1111-4111-8111-111111111111';
const ENV = { OPENAI_API_KEY: 'test-key' };

const header = (/** @type {string} */ text, level = 2) => ({
  type: 'header',
  data: { text, level },
});
const paragraph = (/** @type {string} */ text) => ({ type: 'paragraph', data: { text } });
const list = (/** @type {any[]} */ items, style = 'unordered') => ({
  type: 'list',
  data: { style, items },
});
const item = (/** @type {string} */ content, checked = false, items = []) => ({
  content,
  meta: { checked },
  items,
});

const BLOCKS = [
  header('Actions'),
  list(
    [item('Priya to send the <b>contract</b> by Friday'), item('Book the room', true)],
    'checklist',
  ),
  paragraph('We agreed to launch in March &amp; not before.'),
  { type: 'image', data: { caption: 'Whiteboard' } },
];
const body = (overrides = {}) => ({
  document: { id: DOC_ID, title: 'Kick-off', blocks: BLOCKS },
  today: '2026-12-18',
  ...overrides,
});

/** Answers the handler’s reads in order: the owner, then tasks already added. @param {any[][]} results @returns {any} */
function stubSql(results = [[{ name: 'Sam Lee' }], []]) {
  const queue = [...results];
  /** @type {any} */
  const sql = vi.fn(() => Promise.resolve(queue.length ? queue.shift() : []));
  return sql;
}

/** @param {unknown} output */
function stubModel(output) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ output_text: JSON.stringify(output) }),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const OUTPUT = {
  tasks: [
    { title: 'Send the contract', owner: 'Priya', mine: false, due_date: '2026-12-25' },
    { title: 'Draft the launch plan', owner: null, mine: false, due_date: 'soon' },
  ],
  decisions: ['Launch in March.'],
  emails: [
    { to: ['Priya', 'Priya'], subject: 'Contract', body: 'Hi Priya,\n\nCould you send it?' },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('notesText', () => {
  test('keeps headings, list marks and ticks, and drops markup and wordless blocks', () => {
    expect(notesText('Kick-off', BLOCKS)).toBe(
      [
        '# Kick-off',
        '## Actions',
        '- [ ] Priya to send the contract by Friday',
        '- [x] Book the room',
        'We agreed to launch in March & not before.',
      ].join('\n'),
    );
  });

  test('reads nested, numbered and old plain-string list items', () => {
    const blocks = [
      list([item('One', false, [item('Inner')]), item('Two')], 'ordered'),
      list(['Plain']),
    ];
    expect(notesText('', blocks)).toBe('1. One\n  1. Inner\n2. Two\n- Plain');
  });
  test('reads a long run of unclosed tags without slowing down', () => {
    const started = Date.now();
    expect(notesText('', [paragraph(`${'<'.repeat(500_000)} done`)])).toContain('done');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('notesFromDocument', () => {
  test('includes later-tab notes under each tab title', () => {
    const tabs = [
      { title: 'Overview', blocks: [paragraph('Kick-off notes.')] },
      { title: 'Actions', blocks: [paragraph('Priya will send the contract.')] },
    ];
    expect(notesFromDocument('Kick-off', tabs[0].blocks, tabs)).toBe(
      [
        '# Kick-off',
        '## Overview',
        'Kick-off notes.',
        '## Actions',
        'Priya will send the contract.',
      ].join('\n'),
    );
  });
});

describe('listedDecisions', () => {
  test('reads only the lists under a Decisions heading', () => {
    const blocks = [
      header('Decisions'),
      list([item('Launch in March')]),
      header('Actions'),
      list([item('Send the contract')]),
    ];
    expect(listedDecisions(blocks)).toEqual(['Launch in March']);
  });
});

describe('suggestions', () => {
  test('tidies each kind and gives an unowned task to the note-taker', () => {
    expect(suggestions(OUTPUT)).toEqual({
      tasks: [
        { title: 'Send the contract', owner: 'Priya', mine: false, dueDate: '2026-12-25' },
        { title: 'Draft the launch plan', owner: null, mine: true, dueDate: null },
      ],
      decisions: ['Launch in March.'],
      emails: [{ to: ['Priya'], subject: 'Contract', body: 'Hi Priya,\n\nCould you send it?' }],
    });
  });

  test('leaves out what is already a task or already written down, however it is spaced', () => {
    const result = suggestions(OUTPUT, {
      addedTasks: ['send the  contract.'],
      decisions: ['launch in march'],
    });
    expect(result.tasks.map((task) => task.title)).toEqual(['Draft the launch plan']);
    expect(result.decisions).toEqual([]);
  });

  test('lists a thing once, drops malformed entries and an impossible date', () => {
    const result = suggestions({
      tasks: [
        { title: 'Call Ana', owner: null, mine: true, due_date: '2026-02-31' },
        { title: 'call ana', owner: null, mine: true, due_date: null },
        { title: '   ' },
        null,
        'Call Ana',
      ],
      decisions: ['Agreed.', 'agreed', 7, ''],
      emails: [{ to: 'Ana', subject: 'Hi', body: 'Hello' }, { subject: '', body: 'x' }, null],
    });
    expect(result.tasks).toEqual([{ title: 'Call Ana', owner: null, mine: true, dueDate: null }]);
    expect(result.decisions).toEqual(['Agreed.']);
    expect(result.emails).toEqual([{ to: [], subject: 'Hi', body: 'Hello' }]);
  });

  test('stops at 20 tasks, 15 decisions and 5 emails', () => {
    const many = (/** @type {number} */ n, /** @type {(i: number) => any} */ make) =>
      Array.from({ length: n }, (_, i) => make(i));
    const result = suggestions({
      tasks: many(30, (i) => ({ title: `Task ${i}`, owner: null, mine: true, due_date: null })),
      decisions: many(30, (i) => `Decision ${i}`),
      emails: many(9, (i) => ({ to: [], subject: `S${i}`, body: 'b' })),
    });
    expect(result.tasks).toHaveLength(20);
    expect(result.decisions).toHaveLength(15);
    expect(result.emails).toHaveLength(5);
  });

  test('refuses an answer that is not an object', () => {
    expect(() => suggestions(null)).toThrow('Invalid follow-through output');
  });
});

describe('handleMeetingFollowThrough', () => {
  test('answers with suggestions, leaving out tasks already made from these notes', async () => {
    const fetchMock = stubModel(OUTPUT);
    const sql = stubSql([[{ name: 'Sam Lee' }], [{ content: 'Draft the launch plan' }]]);
    const response = await handleMeetingFollowThrough(sql, USER_ID, body(), ENV);
    await expectContractResponse('ai.meetingFollowThrough', response);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.tasks).toEqual([
      { title: 'Send the contract', owner: 'Priya', mine: false, dueDate: '2026-12-25' },
    ]);
    expect(result.decisions).toEqual(['Launch in March.']);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.store).toBe(false);
    expect(sent.input[0].content).toContain('untrusted');
    expect(JSON.parse(sent.input.at(-1).content)).toEqual({
      today: '2026-12-18',
      note_taker: 'Sam Lee',
      already_added: ['Draft the launch plan'],
      notes: notesText('Kick-off', BLOCKS),
    });
  });

  test('reads notes from later tabs, not only the open tab', async () => {
    const fetchMock = stubModel(OUTPUT);
    const later = [paragraph('Dana will book the venue on Friday.')];
    const response = await handleMeetingFollowThrough(
      stubSql(),
      USER_ID,
      body({
        document: {
          id: DOC_ID,
          title: 'Kick-off',
          blocks: BLOCKS,
          tabs: [
            { title: 'Overview', blocks: BLOCKS },
            { title: 'Actions', blocks: later },
          ],
        },
      }),
      ENV,
    );
    expect(response.status).toBe(200);
    const notes = JSON.parse(
      JSON.parse(fetchMock.mock.calls[0][1].body).input.at(-1).content,
    ).notes;
    expect(notes).toContain('## Overview');
    expect(notes).toContain('Priya to send the contract by Friday');
    expect(notes).toContain('## Actions');
    expect(notes).toContain('Dana will book the venue on Friday.');
  });

  test('does not offer a decision already listed on a later tab', async () => {
    stubModel(OUTPUT);
    const response = await handleMeetingFollowThrough(
      stubSql(),
      USER_ID,
      body({
        document: {
          id: DOC_ID,
          title: 'Kick-off',
          blocks: BLOCKS,
          tabs: [
            { title: 'Overview', blocks: BLOCKS },
            { title: 'Decisions', blocks: [header('Decisions'), list([item('Launch in March')])] },
          ],
        },
      }),
      ENV,
    );
    expect((await response.json()).decisions).toEqual([]);
  });

  test('does not offer a decision the notes already list', async () => {
    stubModel(OUTPUT);
    const blocks = [...BLOCKS, header('Decisions'), list([item('Launch in March')])];
    const response = await handleMeetingFollowThrough(
      stubSql(),
      USER_ID,
      body({ document: { id: DOC_ID, title: 'Kick-off', blocks } }),
      ENV,
    );
    expect((await response.json()).decisions).toEqual([]);
  });

  test.each([
    ['no document', { document: null }],
    ['a malformed document id', { document: { id: 'nope', title: '', blocks: [] } }],
    ['blocks that are not blocks', { document: { id: DOC_ID, title: '', blocks: ['x'] } }],
    [
      'more than 500 blocks',
      { document: { id: DOC_ID, title: '', blocks: Array(501).fill(paragraph('x')) } },
    ],
    ['no date', { today: undefined }],
    ['an impossible date', { today: '2026-02-31' }],
    [
      'notes too long to read at once',
      { document: { id: DOC_ID, title: '', blocks: [paragraph('x'.repeat(40_001))] } },
    ],
    [
      'later-tab notes that push the combined text over the limit',
      {
        document: {
          id: DOC_ID,
          title: '',
          blocks: [paragraph('short')],
          tabs: [
            { title: 'Open', blocks: [paragraph('short')] },
            { title: 'Later', blocks: [paragraph('x'.repeat(40_001))] },
          ],
        },
      },
    ],
  ])('refuses %s without reading the database or spending quota', async (_name, overrides) => {
    const claimQuota = vi.fn();
    const sql = stubSql();
    const response = await handleMeetingFollowThrough(
      sql,
      USER_ID,
      body(overrides),
      ENV,
      claimQuota,
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
    expect(claimQuota).not.toHaveBeenCalled();
  });

  test('answers 404 for a document the caller does not own', async () => {
    const fetchMock = stubModel(OUTPUT);
    const claimQuota = vi.fn();
    const response = await handleMeetingFollowThrough(
      stubSql([[]]),
      USER_ID,
      body(),
      ENV,
      claimQuota,
    );
    expect(response.status).toBe(404);
    expect(claimQuota).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('finds nothing in an almost empty document, without asking the model', async () => {
    const fetchMock = stubModel(OUTPUT);
    const claimQuota = vi.fn();
    const response = await handleMeetingFollowThrough(
      stubSql(),
      USER_ID,
      body({ document: { id: DOC_ID, title: 'Notes', blocks: [] } }),
      ENV,
      claimQuota,
    );
    expect(await response.json()).toEqual({ tasks: [], decisions: [], emails: [] });
    expect(claimQuota).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns the quota response when the allowance is used up', async () => {
    const denied = Response.json({ error: 'slow down' }, { status: 429 });
    const response = await handleMeetingFollowThrough(
      stubSql(),
      USER_ID,
      body(),
      ENV,
      async () => denied,
    );
    expect(response).toBe(denied);
  });

  test('reports a model failure, or an unusable answer, as 502 without logging the notes', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect((await handleMeetingFollowThrough(stubSql(), USER_ID, body(), ENV)).status).toBe(502);
    stubModel('not an object');
    expect((await handleMeetingFollowThrough(stubSql(), USER_ID, body(), ENV)).status).toBe(502);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('contract');
  });
});
