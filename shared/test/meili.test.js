import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockMeili } from './meiliClient.js';
import { isTransientMeiliError } from '../meiliErrors.js';
import {
  MESSAGES_INDEX,
  addDocuments,
  configureIndex,
  createMeiliClient,
  deleteDocuments,
  listDocumentIds,
  failedTasksSince,
  federatedSearch,
  hybridSearch,
  meiliFetch,
  meiliMessageFilter,
} from '../meili.js';
import { DOCUMENTS_INDEX } from '../meili/documents.js';

// federatedSearch calls client.multiSearch directly (not client.index(...)),
// so createMockMeili's per-index `search` stub doesn't cover it — this is a
// minimal stand-in for just that one method.
/** @param {any} [response] */
function createMockMultiSearch(response = { hits: [], estimatedTotalHits: 0 }) {
  const calls = [];
  const client = {
    multiSearch: vi.fn(async (params) => {
      calls.push(params);
      return response;
    }),
  };
  return { client, calls };
}

const ENV = { MEILISEARCH_URL: 'https://meili.test', MEILISEARCH_API_KEY: 'key' };

// Writes that wait for their task poll on timers; run them to completion under
// fake timers so a test neither sleeps nor resolves before the poll.
/** @param {Promise<any>} promise */
async function settle(promise) {
  /** @type {{ok: boolean, value: any}} */
  let outcome = { ok: false, value: undefined };
  const settled = promise.then(
    (value) => {
      outcome = { ok: true, value };
    },
    (error) => {
      outcome = { ok: false, value: error };
    },
  );
  await vi.runAllTimersAsync();
  await settled;
  if (!outcome.ok) throw outcome.value;
  return outcome.value;
}

function useFakeTimers() {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
const USER_ID = '99999999-9999-9999-9999-999999999999';

// Every attribute meiliMessageFilter/MESSAGES_INDEX's toDocument can put
// into a filter expression. MESSAGES_INDEX.filterable must list all of
// these or a filter Meilisearch rejects looks fine in code review and 503s
// in production — see "lists every attribute meiliMessageFilter can filter
// on" below.
const MESSAGE_FILTER_ATTRIBUTES = [
  'from_address',
  'to_address',
  'labels',
  'has_attachments',
  'sent_at',
  'is_archived',
  'is_sent',
  'is_deleted',
  'is_spam',
  'scheduled_for',
];

describe('index descriptors', () => {
  it('describes the messages index', () => {
    expect(MESSAGES_INDEX.name).toBe('messages');
    expect(MESSAGES_INDEX.primaryKey).toBe('id');
    expect(MESSAGES_INDEX.searchable).toContain('subject');
    expect(MESSAGES_INDEX.filterable).toContain('user_id');
  });

  // The embedder is what retires our own pipeline; the model must not drift.
  it('embeds with text-embedding-3-small at 1536 dimensions', () => {
    expect(MESSAGES_INDEX.embedder.source).toBe('openAi');
    expect(MESSAGES_INDEX.embedder.model).toBe('text-embedding-3-small');
    expect(MESSAGES_INDEX.embedder.dimensions).toBe(1536);
  });

  // meiliMessageFilter builds expressions against from_address/to_address/
  // is_spam/scheduled_for (folder filters) alongside the older attributes —
  // Meilisearch rejects a filter on a non-filterable attribute outright, so
  // this list drifting from the filter builder is a 503, not a wrong answer.
  it('lists every attribute meiliMessageFilter can filter on', () => {
    for (const attr of MESSAGE_FILTER_ATTRIBUTES) {
      expect(MESSAGES_INDEX.filterable).toContain(attr);
    }
  });
});

describe('configureIndex', () => {
  useFakeTimers();

  it('sends settings and the embedder together', async () => {
    const { client, calls } = createMockMeili();

    await settle(configureIndex(ENV, MESSAGES_INDEX, client));

    const [call] = calls;
    expect(call.index).toBe('messages');
    expect(call.method).toBe('updateSettings');
    expect(call.args.searchableAttributes).toEqual(MESSAGES_INDEX.searchable);
    expect(call.args.rankingRules.at(-1)).toBe('sent_at:desc');
    expect(call.args.typoTolerance.minWordSizeForTypos).toEqual({ oneTypo: 6, twoTypos: 12 });
    expect(call.args.embedders.default.source).toBe('openAi');
  });

  // Conversational search reads an index's chat settings for what to tell the
  // model and how to render a hit; they travel with the rest of the settings.
  it('sends the chat settings for every index', async () => {
    const { client, calls } = createMockMeili();

    await settle(configureIndex(ENV, MESSAGES_INDEX, client));

    expect(calls[0].args.chat).toEqual(MESSAGES_INDEX.chat);
    expect(MESSAGES_INDEX.chat.searchParameters.hybrid.embedder).toBe('default');
  });

  // The key reaches Meilisearch through settings; without it the embedder is
  // configured but cannot embed.
  it('passes the OpenAI key to the embedder', async () => {
    const { client, calls } = createMockMeili();

    await settle(configureIndex({ ...ENV, OPENAI_API_KEY: 'sk-test' }, MESSAGES_INDEX, client));

    expect(calls[0].args.embedders.default.apiKey).toBe('sk-test');
  });
});

describe('hybridSearch', () => {
  it('filters weak text matches without excluding filter-only results', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [] } });
    await hybridSearch(
      ENV,
      MESSAGES_INDEX,
      { userId: USER_ID, text: 'invoice', limit: 20 },
      client,
    );
    await hybridSearch(ENV, MESSAGES_INDEX, { userId: USER_ID, text: '', limit: 20 }, client);
    expect(calls[0].args.params.rankingScoreThreshold).toBe(0.5);
    expect(calls[1].args.params.rankingScoreThreshold).toBeUndefined();
  });
  it('always filters by user_id', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [{ id: 'a' }] } });

    await hybridSearch(ENV, MESSAGES_INDEX, { userId: USER_ID, text: 'roof', limit: 20 }, client);

    expect(calls[0].args.params.filter).toContain(`user_id = '${USER_ID}'`);
  });

  it('asks for hybrid ranking at the descriptor default', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [] } });

    await hybridSearch(ENV, MESSAGES_INDEX, { userId: USER_ID, text: 'roof', limit: 20 }, client);

    expect(calls[0].args.params.hybrid).toEqual({ embedder: 'default', semanticRatio: 0.5 });
  });

  it('lets a caller override semanticRatio', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [] } });

    await hybridSearch(
      ENV,
      MESSAGES_INDEX,
      { userId: USER_ID, text: 'roof', limit: 20, semanticRatio: 1 },
      client,
    );

    expect(calls[0].args.params.hybrid.semanticRatio).toBe(1);
  });

  it('ands extra filters onto the user filter', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [] } });

    await hybridSearch(
      ENV,
      MESSAGES_INDEX,
      { userId: USER_ID, text: 'roof', filter: 'is_archived = false', limit: 20 },
      client,
    );

    expect(calls[0].args.params.filter).toBe(`user_id = '${USER_ID}' AND (is_archived = false)`);
  });

  it('keeps an OR in the caller filter inside the user_id conjunction', async () => {
    const { client, calls } = createMockMeili({ search: { hits: [] } });

    await hybridSearch(
      ENV,
      MESSAGES_INDEX,
      { userId: USER_ID, filter: 'is_starred = true OR is_unread = true', limit: 20 },
      client,
    );

    expect(calls[0].args.params.filter).toBe(
      `user_id = '${USER_ID}' AND (is_starred = true OR is_unread = true)`,
    );
  });

  it('returns hit ids in Meilisearch order', async () => {
    const { client } = createMockMeili({ search: { hits: [{ id: 'b' }, { id: 'a' }] } });

    const ids = await hybridSearch(
      ENV,
      MESSAGES_INDEX,
      { userId: USER_ID, text: 'roof', limit: 20 },
      client,
    );

    expect(ids).toEqual([{ id: 'b' }, { id: 'a' }]);
  });
});

describe('addDocuments', () => {
  useFakeTimers();

  it('maps rows through the descriptor and sends the primary key', async () => {
    const { client, calls } = createMockMeili();

    await settle(
      addDocuments(
        ENV,
        MESSAGES_INDEX,
        [{ id: 'm1', user_id: USER_ID, subject: 'Roof', body_text: 'tiles', labels: [] }],
        client,
      ),
    );

    expect(calls[0].args.opts).toEqual({ primaryKey: 'id' });
    expect(calls[0].args.docs[0]).toMatchObject({ id: 'm1', subject: 'Roof' });
  });

  // For waitUntil paths that cannot afford to poll: acceptance only, even for
  // a task that will go on to fail.
  it('resolves on enqueue without polling when told not to wait', async () => {
    const { client } = createMockMeili({ task: { uid: 2, status: 'failed' } });

    await expect(
      addDocuments(ENV, MESSAGES_INDEX, [], client, { waitForTask: false }),
    ).resolves.toEqual({ taskUid: 2, status: 'enqueued' });
    expect(client.tasks.getTask).not.toHaveBeenCalled();
  });
});

describe('deleteDocuments', () => {
  it('deletes by id from the descriptor index', async () => {
    const { client, calls } = createMockMeili();

    await deleteDocuments(ENV, MESSAGES_INDEX, ['m1'], client);

    expect(calls[0]).toMatchObject({ index: 'messages', method: 'deleteDocuments', args: ['m1'] });
  });

  // Nothing is stamped on a delete, so it does not poll the task.
  it('resolves once Meilisearch accepts the delete', async () => {
    const { client } = createMockMeili({ task: { uid: 3, status: 'failed' } });

    await expect(deleteDocuments(ENV, MESSAGES_INDEX, ['m1'], client)).resolves.toEqual({
      taskUid: 3,
      status: 'enqueued',
    });
    expect(client.tasks.getTask).not.toHaveBeenCalled();
  });
});

describe('listDocumentIds', () => {
  it('asks only for ids and returns them with the index total', async () => {
    const { client, calls } = createMockMeili({
      documents: { results: [{ id: 'm1' }, { id: 'm2' }], total: 9 },
    });

    await expect(
      listDocumentIds(ENV, MESSAGES_INDEX, { offset: 4, limit: 2 }, client),
    ).resolves.toEqual({ ids: ['m1', 'm2'], total: 9 });
    expect(calls[0]).toMatchObject({
      index: 'messages',
      method: 'getDocuments',
      args: { fields: ['id'], offset: 4, limit: 2 },
    });
  });
});

// MESSAGES_INDEX.toDocument is the only document mapping now — meiliSync.js
// (mail-app-ingest's write path) calls addDocuments with MESSAGES_INDEX
// directly, so there is no longer a second builder to keep in sync.
describe('MESSAGES_INDEX.toDocument — is_spam and scheduled_for', () => {
  const ROW = {
    id: 'm1',
    user_id: USER_ID,
    sent_at: '2026-01-15T00:00:00Z',
    scheduled_for: '2026-01-16T00:00:00Z',
    spam_verdict: 'spam',
  };

  it('is_spam is true only when spam_verdict is exactly "spam"', () => {
    expect(MESSAGES_INDEX.toDocument(ROW).is_spam).toBe(true);

    expect(MESSAGES_INDEX.toDocument({ ...ROW, spam_verdict: 'inbox' }).is_spam).toBe(false);
    // No message_ai row at all (LEFT JOIN yields undefined/null) must not
    // read as spam.
    expect(MESSAGES_INDEX.toDocument({ ...ROW, spam_verdict: undefined }).is_spam).toBe(false);
  });

  it('scheduled_for is epoch seconds, and 0 (not null) when unset', () => {
    const expected = Math.floor(Date.parse(ROW.scheduled_for) / 1000);
    expect(MESSAGES_INDEX.toDocument(ROW).scheduled_for).toBe(expected);

    expect(MESSAGES_INDEX.toDocument({ ...ROW, scheduled_for: null }).scheduled_for).toBe(0);
  });

  it('excludes held content using the existing deletion filter and restores it without losing spam state', () => {
    for (const screening_status of ['held', 'blocked']) {
      expect(MESSAGES_INDEX.toDocument({ ...ROW, screening_status })).toMatchObject({
        is_deleted: true,
        is_spam: true,
      });
    }
    expect(MESSAGES_INDEX.toDocument({ ...ROW, screening_status: 'allowed' })).toMatchObject({
      is_deleted: false,
      is_spam: true,
    });
    expect(
      MESSAGES_INDEX.toDocument({ ...ROW, screening_status: 'allowed', is_deleted: true })
        .is_deleted,
    ).toBe(true);
  });
});

// The filter builder used by hybridSearch (via search.js/ask.js).
//
// Ground truth is the folder-filter table in meili.js (folderFilterParts):
//   all      NOT deleted
//   done     NOT deleted AND archived
//   sent     NOT deleted AND NOT archived AND is_sent
//   spam     NOT deleted AND NOT archived AND NOT sent AND spam_verdict = 'spam'
//   snoozed  NOT deleted AND NOT archived AND NOT sent AND spam_verdict <> 'spam' AND scheduled_for > now()
//   inbox    NOT deleted AND NOT archived AND NOT sent AND spam_verdict <> 'spam' AND (scheduled_for IS NULL OR scheduled_for <= now())
//   (none)   NOT deleted AND NOT archived
describe('meiliMessageFilter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes archived messages but excludes deleted messages by default (no in: filter)', () => {
    expect(meiliMessageFilter({})).toBe('is_deleted = false');
  });

  it('matches from: and to: exactly', () => {
    const filter = meiliMessageFilter({ from: 'bob@example.com', to: 'jane@example.com' });
    expect(filter).toContain("from_address = 'bob@example.com'");
    expect(filter).toContain("to_address = 'jane@example.com'");
  });

  it('maps tag to labels and has:attachment to has_attachments', () => {
    const filter = meiliMessageFilter({ tag: 'Personal', hasAttachment: true });
    expect(filter).toContain("labels = 'Personal'");
    expect(filter).toContain('has_attachments = true');
  });

  // sent_at is stored in the index as epoch SECONDS, not milliseconds.
  it('filters before:/after: on sent_at in epoch seconds', () => {
    const filter = meiliMessageFilter({ before: '2026-01-31', after: '2026-01-01' });
    expect(filter).toContain(`sent_at < ${Math.floor(Date.parse('2026-01-31') / 1000)}`);
    expect(filter).toContain(`sent_at >= ${Math.floor(Date.parse('2026-01-01') / 1000)}`);
  });

  // A date operator that parses to NaN used to emit `sent_at < NaN`, which
  // Meilisearch rejects — so a typo took search down with a 503 instead of
  // simply not constraining the range.
  it('drops an unparseable before:/after: instead of emitting NaN', () => {
    const filter = meiliMessageFilter({ before: '2026-13-45', after: 'yesterday' });
    expect(filter ?? '').not.toContain('NaN');
    expect(filter ?? '').not.toContain('sent_at');
  });

  it('keeps a valid bound when the other one is unparseable', () => {
    const filter = meiliMessageFilter({ before: '2026-13-45', after: '2026-01-01' });
    expect(filter).toContain(`sent_at >= ${Math.floor(Date.parse('2026-01-01') / 1000)}`);
    expect(filter).not.toContain('NaN');
  });

  it('in:all excludes only deleted mail (archived mail is included)', () => {
    expect(meiliMessageFilter({ in: 'all' })).toBe('is_deleted = false');
  });

  // cookie-web-search's mailQuery.js MAIL_FOLDERS are {inbox, sent, spam, snoozed, done, all} —
  // "done" is the archived folder, not "archived".
  it('in:done maps to is_archived = true', () => {
    expect(meiliMessageFilter({ in: 'done' })).toBe('is_deleted = false AND is_archived = true');
  });

  // Regression: the original implementation omitted "AND NOT is_archived",
  // so archived sent copies would have shown up under in:sent too.
  it('in:sent excludes deleted AND archived mail', () => {
    expect(meiliMessageFilter({ in: 'sent' })).toBe(
      'is_deleted = false AND is_archived = false AND is_sent = true',
    );
  });

  it('in:spam requires is_spam = true and excludes archived/sent mail', () => {
    expect(meiliMessageFilter({ in: 'spam' })).toBe(
      'is_deleted = false AND is_archived = false AND is_sent = false AND is_spam = true',
    );
  });

  it('in:snoozed requires scheduled_for in the future, and excludes spam', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(meiliMessageFilter({ in: 'snoozed' })).toBe(
      `is_deleted = false AND is_archived = false AND is_sent = false AND is_spam = false AND scheduled_for > ${now}`,
    );
  });

  // scheduled_for is stored as 0 (not null) when unset, so a single
  // `<= now` comparison covers Postgres's "IS NULL OR <= now()".
  it('in:inbox requires scheduled_for now-or-past, and excludes spam', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(meiliMessageFilter({ in: 'inbox' })).toBe(
      `is_deleted = false AND is_archived = false AND is_sent = false AND is_spam = false AND scheduled_for <= ${now}`,
    );
  });

  // The one case where deleted mail is wanted: is_deleted flips to true
  // instead of the default exclusion. Not a value cookie-web-search's mailQuery.js MAIL_FOLDERS
  // produces today (see the file's own comment), but must stay correct.
  it('in:trash flips is_deleted to true instead of excluding it', () => {
    expect(meiliMessageFilter({ in: 'trash' })).toBe('is_deleted = true');
  });

  // An unrecognized in: value (should never reach here — mailQuery.js
  // rejects it — but defensively) falls back to the same default as no
  // filter at all, never to something more permissive.
  it('falls back to the default exclusion for an unrecognized folder', () => {
    expect(meiliMessageFilter({ in: 'bogus' })).toBe('is_deleted = false');
  });

  it('escapes a single quote and a backslash in from/to/tag values', () => {
    expect(meiliMessageFilter({ tag: "o'brien" })).toContain("labels = 'o\\'brien'");
    expect(meiliMessageFilter({ from: 'back\\slash' })).toContain("from_address = 'back\\\\slash'");
  });
});

describe('federatedSearch', () => {
  it('applies the mail relevance floor only to text searches in the mail index', async () => {
    const { client, calls } = createMockMultiSearch();
    await federatedSearch(
      ENV,
      [
        { descriptor: MESSAGES_INDEX, q: 'invoice' },
        { descriptor: MESSAGES_INDEX, q: '' },
        { descriptor: DOCUMENTS_INDEX, q: 'invoice' },
      ],
      { userId: USER_ID, limit: 20 },
      client,
    );
    expect(calls[0].queries.map((q) => q.rankingScoreThreshold)).toEqual([
      0.5,
      undefined,
      undefined,
    ]);
  });
  it('injects the escaped user_id filter into every query', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [
        { descriptor: MESSAGES_INDEX, q: 'roof' },
        { descriptor: DOCUMENTS_INDEX, q: 'roof' },
      ],
      { userId: "o'brien", limit: 20 },
      client,
    );

    const { queries } = calls[0];
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.filter).toContain("user_id = 'o\\'brien'");
    }
  });

  it('ands a unit filter onto the user filter', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof', filter: 'is_starred = true' }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].filter).toBe(`user_id = '${USER_ID}' AND (is_starred = true)`);
  });

  it('applies hybrid at the descriptor default when a unit is semantic (the default)', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof' }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].hybrid).toEqual({ embedder: 'default', semanticRatio: 0.5 });
  });

  it('lets a unit override semanticRatio', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof', semanticRatio: 1 }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].hybrid.semanticRatio).toBe(1);
  });

  // mode=keyword must skip hybrid entirely — no embedder, no embedding call —
  // rather than sending semanticRatio: 0, so a unit marked non-semantic never
  // touches the embedder at all.
  it('omits hybrid entirely when a unit is not semantic', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof', semantic: false }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].hybrid).toBeUndefined();
  });

  it('forwards federationOptions.weight when a unit sets one', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof', weight: 2 }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].federationOptions).toEqual({ weight: 2 });
  });

  it('omits attributesToRetrieve overrides — always ids only', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof' }],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].attributesToRetrieve).toEqual(['id']);
  });

  it('forwards a unit sort when given, and omits it otherwise', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [
        { descriptor: MESSAGES_INDEX, q: '', sort: ['sent_at:desc'] },
        { descriptor: DOCUMENTS_INDEX, q: '' },
      ],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(calls[0].queries[0].sort).toEqual(['sent_at:desc']);
    expect(calls[0].queries[1].sort).toBeUndefined();
  });

  it('sends federation limit/offset from options, defaulting offset to 0', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof' }],
      { userId: USER_ID, limit: 30 },
      client,
    );

    expect(calls[0].federation).toEqual({ limit: 30, offset: 0 });
  });

  it('passes offset through when given', async () => {
    const { client, calls } = createMockMultiSearch();

    await federatedSearch(
      ENV,
      [{ descriptor: MESSAGES_INDEX, q: 'roof' }],
      { userId: USER_ID, limit: 30, offset: 10 },
      client,
    );

    expect(calls[0].federation).toEqual({ limit: 30, offset: 10 });
  });

  it('returns hits with id and _federation, plus estimatedTotalHits', async () => {
    const { client } = createMockMultiSearch({
      hits: [
        { id: 'm1', _federation: { indexUid: 'messages', queriesPosition: 0 } },
        { id: 'd1', _federation: { indexUid: 'documents', queriesPosition: 1 } },
      ],
      estimatedTotalHits: 2,
    });

    const result = await federatedSearch(
      ENV,
      [
        { descriptor: MESSAGES_INDEX, q: 'roof' },
        { descriptor: DOCUMENTS_INDEX, q: 'roof' },
      ],
      { userId: USER_ID, limit: 20 },
      client,
    );

    expect(result.estimatedTotalHits).toBe(2);
    expect(result.hits).toEqual([
      { id: 'm1', _federation: { indexUid: 'messages', queriesPosition: 0 } },
      { id: 'd1', _federation: { indexUid: 'documents', queriesPosition: 1 } },
    ]);
  });
});

describe('index acknowledgement', () => {
  useFakeTimers();

  it.each(['failed', 'canceled'])(
    'rejects a %s task after enqueue acknowledgement',
    async (status) => {
      const { client } = createMockMeili({ task: { uid: 2, status } });
      await expect(settle(addDocuments(ENV, MESSAGES_INDEX, [], client))).rejects.toThrow(status);
    },
  );

  it('does not resolve a write until the engine finishes the task', async () => {
    const statuses = ['enqueued', 'processing', 'succeeded'];
    const getTask = vi.fn(async (uid) => ({ uid, status: statuses.shift() }));
    const client = /** @type {any} */ ({
      index: () => ({ addDocuments: () => Promise.resolve({ taskUid: 7 }) }),
      tasks: { getTask },
    });
    let finished = false;
    const write = addDocuments(ENV, MESSAGES_INDEX, [], client).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(1499);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(getTask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    await write;
    expect(getTask).toHaveBeenCalledTimes(3);
    expect(finished).toBe(true);
  });

  it('keeps polling the accepted task after a plain-text gateway failure', async () => {
    const { client, calls } = createMockMeili();
    client.tasks.getTask.mockRejectedValueOnce(
      Object.assign(new Error('502: '), { response: { status: 502 } }),
    );
    await expect(settle(addDocuments(ENV, MESSAGES_INDEX, [], client))).resolves.toEqual({
      taskUid: 2,
      status: 'succeeded',
    });
    expect(calls.filter((call) => call.method === 'addDocuments')).toHaveLength(1);
    expect(client.tasks.getTask.mock.calls).toEqual([[2], [2]]);
  });

  it('does not retry malformed JSON without a gateway signature', async () => {
    const { client } = createMockMeili();
    const error = new SyntaxError('Unexpected end of JSON input');
    client.tasks.getTask.mockRejectedValueOnce(error);
    await expect(settle(addDocuments(ENV, MESSAGES_INDEX, [], client))).rejects.toBe(error);
    expect(client.tasks.getTask).toHaveBeenCalledOnce();
  });

  it('bounds repeated gateway failures by the task deadline', async () => {
    const { client, calls } = createMockMeili();
    client.tasks.getTask.mockRejectedValue(
      Object.assign(new Error('gateway'), { response: { status: 503 } }),
    );
    await expect(settle(addDocuments(ENV, MESSAGES_INDEX, [], client))).rejects.toThrow(
      'not finished after 20000ms',
    );
    expect(client.tasks.getTask).toHaveBeenCalledTimes(11);
    expect(calls.filter((call) => call.method === 'addDocuments')).toHaveLength(1);
  });

  it('backs off between polls and gives up after 20s', async () => {
    const getTask = vi.fn(async (uid) => ({ uid, status: 'processing' }));
    const client = /** @type {any} */ ({
      index: () => ({ addDocuments: () => Promise.resolve({ taskUid: 7 }) }),
      tasks: { getTask },
    });
    await expect(settle(addDocuments(ENV, MESSAGES_INDEX, [], client))).rejects.toThrow(
      'not finished',
    );
    // 500ms, 1s, then every 2s: far fewer requests than a fixed 250ms poll.
    expect(getTask).toHaveBeenCalledTimes(11);
  });
});

describe('failedTasksSince', () => {
  const since = new Date('2026-11-07T10:00:00Z');

  /** @param {any} response */
  function createMockTasks(response) {
    const getTasks = vi.fn(async () => response);
    return { client: { tasks: { getTasks } }, getTasks };
  }

  it('asks for failed tasks enqueued after the given time and keeps only the count and a safe sample', async () => {
    const { client, getTasks } = createMockTasks({
      total: 4,
      results: [
        {
          uid: 9,
          indexUid: 'messages',
          type: 'documentAdditionOrUpdate',
          error: { code: 'vector_embedding_error', message: 'details about document 7f3a' },
          details: { receivedDocuments: 3 },
        },
      ],
    });

    const result = await failedTasksSince(ENV, since, client);

    expect(getTasks).toHaveBeenCalledExactlyOnceWith({
      statuses: ['failed'],
      afterEnqueuedAt: '2026-11-07T10:00:00.000Z',
      limit: 1,
    });
    expect(result).toEqual({
      total: 4,
      sample: {
        uid: 9,
        indexUid: 'messages',
        type: 'documentAdditionOrUpdate',
        errorCode: 'vector_embedding_error',
      },
    });
    expect(JSON.stringify(result)).not.toContain('7f3a');
  });

  it('returns only the total when nothing failed', async () => {
    const { client } = createMockTasks({ total: 0, results: [] });
    expect(await failedTasksSince(ENV, since, client)).toEqual({ total: 0 });
  });
});

describe('Workers VPC Meilisearch transport', () => {
  it('rewrites https to http and routes through MEILISEARCH_VPC', async () => {
    const vpcFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const env = { ...ENV, MEILISEARCH_VPC: { fetch: vpcFetch } };

    const response = await meiliFetch(env, 'https://meili.test/health', { method: 'GET' });

    expect(response.status).toBe(200);
    expect(vpcFetch).toHaveBeenCalledOnce();
    const [calledUrl, calledInit] = /** @type {any} */ (vpcFetch.mock.calls[0]);
    expect(calledUrl.href).toBe('http://meili.test/health');
    expect(calledInit).toEqual({ method: 'GET' });
  });

  it('parses JSON, handles 204, and throws typed Meilisearch errors via VPC', async () => {
    const vpcFetch = vi.fn();
    const client = createMeiliClient({ ...ENV, MEILISEARCH_VPC: { fetch: vpcFetch } });

    vpcFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'available' }), { status: 200 }),
    );
    expect(await client.health()).toEqual({ status: 'available' });

    vpcFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await client.httpRequest.delete({ path: 'indexes/messages' })).toBeUndefined();

    vpcFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'missing', code: 'index_not_found' }), {
        status: 404,
      }),
    );
    const notFoundErr = await client.getIndex('missing').catch((error) => error);
    expect(notFoundErr.name).toBe('MeilisearchRequestError');
    expect(notFoundErr.cause?.name).toBe('MeilisearchApiError');
    expect(notFoundErr.cause?.cause?.code).toBe('index_not_found');
    expect(isTransientMeiliError(notFoundErr)).toBe(false);

    vpcFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    const gatewayErr = await client.getIndex('messages').catch((error) => error);
    expect(isTransientMeiliError(gatewayErr)).toBe(true);

    vpcFetch.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    const badJsonErr = await client.getIndex('messages').catch((error) => error);
    expect(isTransientMeiliError(badJsonErr)).toBe(false);

    vpcFetch.mockRejectedValueOnce(new TypeError('tunnel down'));
    const networkErr = await client.getIndex('messages').catch((error) => error);
    expect(networkErr.name).toBe('MeilisearchRequestError');
    expect(isTransientMeiliError(networkErr)).toBe(true);
  });

  it('sends Cloudflare Access headers when configured without VPC', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'available' }), { status: 200 }),
      );
    const client = createMeiliClient({
      ...ENV,
      CF_ACCESS_CLIENT_ID: 'id-123',
      CF_ACCESS_CLIENT_SECRET: 'secret-456',
    });
    expect(await client.health()).toEqual({ status: 'available' });
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('CF-Access-Client-Id')).toBe('id-123');
    expect(headers.get('CF-Access-Client-Secret')).toBe('secret-456');
    fetchSpy.mockRestore();
  });
});
