import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { handleReplyCoverage, unansweredQuestions } from '../src/replyCoverage.js';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';
const ENV = { OPENAI_API_KEY: 'test-key' };
const ORIGINAL =
  'Hi Sam,\n\nCan you do Thursday at 3pm? Also, is the £4k budget\nstill OK?\n\n' +
  'Please send the signed copy by Friday.\n\nHow are you, by the way?\n\nThanks,\nAlex';

/** @param {unknown[][]} results @returns {any} */
function stubSql(results = [[{ from_name: 'Alex', subject: 'Plan', body_text: ORIGINAL }]]) {
  const queue = [...results];
  /** @type {any} */
  const sql = () => Promise.resolve(queue.length ? queue.shift() : []);
  return sql;
}

/** @param {unknown} questions */
function stubModel(questions) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ output_text: JSON.stringify({ questions }) }),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const q = (/** @type {string} */ quote, answered = false, confidence = 0.95) => ({
  quote,
  answered,
  confidence,
});
const body = (overrides = {}) => ({
  replyToMessageId: MESSAGE_ID,
  text: 'Thursday works.',
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('unansweredQuestions', () => {
  test('keeps questions the model is sure were not answered, in the email’s order', () => {
    expect(
      unansweredQuestions(
        [
          q('Please send the signed copy by Friday.'),
          q('Can you do Thursday at 3pm?', true),
          q('is the £4k budget still OK?'),
        ],
        ORIGINAL,
      ),
    ).toEqual(['is the £4k budget\nstill OK?', 'Please send the signed copy by Friday.']);
  });

  test.each([
    ['an unsure verdict', [q('is the £4k budget still OK?', false, 0.7)]],
    ['a quote that is not in the email', [q('Will you wire the money today?')]],
    ['a quote too short to be a question', [q('OK?')]],
    ['something that is not a list', { quote: 'x' }],
    ['entries of the wrong shape', [null, 'Can you do Thursday at 3pm?', { quote: 7 }]],
  ])('drops %s', (_name, questions) => {
    expect(unansweredQuestions(questions, ORIGINAL)).toEqual([]);
  });

  test('matches a quote whatever its spacing, quotes or case, and returns the email’s words', () => {
    expect(unansweredQuestions([q('  can you do   thursday at 3PM?  ')], ORIGINAL)).toEqual([
      'Can you do Thursday at 3pm?',
    ]);
  });

  test('lists a question once and stops at five', () => {
    const original = Array.from({ length: 8 }, (_, i) => `Is option number ${i} acceptable?`).join(
      '\n',
    );
    const questions = original.split('\n').map((line) => q(line));
    expect(unansweredQuestions([...questions, questions[0]], original)).toHaveLength(5);
  });
});

describe('unansweredQuestions with awkward text', () => {
  const open = (/** @type {string} */ quote) => [{ quote, answered: false, confidence: 0.95 }];

  test('returns the right words after a letter that folds to two', () => {
    const original =
      'İyi günler İbrahim. İSTANBUL ofisi için teklifi gönderebilir misiniz? Teşekkürler';
    expect(
      unansweredQuestions(open('İSTANBUL ofisi için teklifi gönderebilir misiniz?'), original),
    ).toEqual(['İSTANBUL ofisi için teklifi gönderebilir misiniz?']);
    expect(unansweredQuestions(open('Can you call me?'), 'Thanks İ. Can you call me?')).toEqual([
      'Can you call me?',
    ]);
  });

  test('finds a quote whose capitals fold differently as a whole', () => {
    expect(
      unansweredQuestions(
        open('Μπορείς να στείλεις ΤΙΣ ΤΙΜΕΣ;'),
        'Γεια. Μπορείς να στείλεις ΤΙΣ ΤΙΜΕΣ; Ευχαριστώ',
      ),
    ).toEqual(['Μπορείς να στείλεις ΤΙΣ ΤΙΜΕΣ;']);
  });

  test('drops a quote that runs to a paragraph', () => {
    const long = `Can you ${'really '.repeat(60)}confirm?`;
    expect(unansweredQuestions(open(long), `Hello. ${long} Thanks.`)).toEqual([]);
  });
});

describe('handleReplyCoverage', () => {
  test('answers with the questions the reply leaves open', async () => {
    const fetchMock = stubModel([
      q('Can you do Thursday at 3pm?', true),
      q('Please send the signed copy by Friday.'),
    ]);
    const response = await handleReplyCoverage(stubSql(), USER_ID, body(), ENV);
    await expectContractResponse('ai.replyCoverage', response);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      unanswered: ['Please send the signed copy by Friday.'],
    });
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    const user = JSON.parse(sent.input.at(-1).content);
    expect(user).toEqual({ original_email: ORIGINAL, reply: 'Thursday works.' });
    expect(sent.input[0].content).toContain('untrusted');
  });

  test.each([
    ['no reply text', { text: '   ' }],
    ['no message id', { replyToMessageId: '' }],
    ['a malformed message id', { replyToMessageId: 'nope' }],
  ])('refuses %s without spending quota', async (_name, overrides) => {
    const claimQuota = vi.fn();
    const response = await handleReplyCoverage(
      stubSql(),
      USER_ID,
      body(overrides),
      ENV,
      claimQuota,
    );
    expect(response.status).toBe(400);
    expect(claimQuota).not.toHaveBeenCalled();
  });

  test('finds nothing, without asking the model, for an email it cannot read', async () => {
    const fetchMock = stubModel([]);
    for (const rows of [[], [{ body_text: '' }], [{ body_text: 'Thanks, see you then.' }]]) {
      const claimQuota = vi.fn();
      const response = await handleReplyCoverage(stubSql([rows]), USER_ID, body(), ENV, claimQuota);
      expect(await response.json()).toEqual({ unanswered: [] });
      expect(claimQuota).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns the quota response when the allowance is used up', async () => {
    const denied = Response.json({ error: 'slow down' }, { status: 429 });
    const response = await handleReplyCoverage(stubSql(), USER_ID, body(), ENV, async () => denied);
    expect(response).toBe(denied);
  });

  test('reports a model failure as 502', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    const response = await handleReplyCoverage(stubSql(), USER_ID, body(), ENV);
    expect(response.status).toBe(502);
  });

  test('sends only the end of a very long reply and the start of a long email', async () => {
    const fetchMock = stubModel([]);
    const long = `Can you confirm? ${'x'.repeat(9000)}`;
    await handleReplyCoverage(
      stubSql([[{ body_text: long }]]),
      USER_ID,
      body({ text: `${'y'.repeat(5000)} END` }),
      ENV,
    );
    const user = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1].body).input.at(-1).content);
    expect(user.original_email.length).toBe(6000);
    expect(user.reply.length).toBe(4000);
    expect(user.reply.endsWith('END')).toBe(true);
  });
});
