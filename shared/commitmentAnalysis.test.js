import { afterEach, describe, expect, test, vi } from 'vitest';
import { analyseCommitments, authoredText, mightPromise } from './commitmentAnalysis.js';

const proposal = "I'll send you the proposal by Friday.";
const refund = "I'll get that refund processed tomorrow.";

function message(text, id = '1', thread = 'thread') {
  return {
    id,
    thread_id: thread,
    text,
    is_sent: false,
    day: '2026-12-16',
    sent_at: new Date('2026-12-16T10:00:0' + id + 'Z'),
  };
}
function model(promises) {
  const fetchMock = vi.fn(async () => Response.json({ output_text: JSON.stringify({ promises }) }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
afterEach(() => vi.unstubAllGlobals());

describe('commitment extraction', () => {
  test('removes quoted history and signatures and normalises typographic apostrophes', () => {
    for (const boundary of [
      'On Monday, Mia wrote:',
      '> ',
      '-----Original Message-----',
      'From: Mia',
      '-- ',
    ]) {
      expect(authoredText('Thanks!\n' + boundary + '\n' + refund)).toBe('Thanks!');
    }
    expect(authoredText('I’ll send you the proposal\nby Friday.')).toBe(proposal);
    expect(mightPromise("We're looking into it")).toBe(false);
  });

  test('anchors deadlines in both directions and only accepts a source quote', async () => {
    const send = { ...message(proposal), is_sent: true };
    const receive = message(refund, '2', 'second');
    const request = model([
      { source: 0, quote: proposal, dueOn: '2026-12-25' },
      { source: 1, quote: refund, dueOn: null },
      { source: 7, quote: refund },
      { source: 0, quote: refund },
      { source: 1, quote: 'processed tomorrow.' },
    ]);
    await expect(analyseCommitments([send, receive], 'key', 'gpt-6-luna')).resolves.toEqual([
      { messageId: '1', quote: proposal, dueOn: '2026-12-18', completedBy: null },
      { messageId: '2', quote: refund, dueOn: '2026-12-17', completedBy: null },
    ]);
    const body = JSON.parse(/** @type {any} */ (request.mock.calls)[0][1].body);
    expect(body.store).toBe(false);
    expect(JSON.parse(body.input[1].content)).toMatchObject([
      { author: 'me', conversation: 0 },
      { author: 'other', conversation: 1 },
    ]);
  });

  test.each([
    "We're looking into it.",
    'Thanks!',
    'We have received your refund request.',
    'Your refund should have been processed.',
    'We have opened a ticket.',
    "We've received your request and are still investigating.",
    'Your refund has not been processed.',
    'Your refund will be issued tomorrow.',
    'Has it been processed?',
  ])('keeps promises open even if the model suggests "%s" closed one', async (evidence) => {
    model([{ source: 0, quote: refund, completedBy: 1, evidence }]);
    expect(
      await analyseCommitments(
        [{ ...message(refund), open: 'previous' }, message(evidence, '2')],
        'key',
        'model',
      ),
    ).toEqual([]);
  });

  test('requires a later matching message and rejects invented evidence', async () => {
    const evidence = 'Your refund has been processed.';
    const previous = { ...message(refund, '2'), open: 'previous' };
    for (const other of [
      message(evidence, '1'),
      message(evidence, '3', 'other'),
      message('Unrelated', '3'),
    ]) {
      model([{ source: 0, quote: refund, completedBy: 1, evidence }]);
      expect(await analyseCommitments([previous, other], 'key', 'model')).toEqual([]);
    }
    model([{ source: 0, quote: refund, completedBy: 1, evidence }]);
    expect(await analyseCommitments([previous, message(evidence, '3')], 'key', 'model')).toEqual([
      { id: 'previous', completedBy: '3' },
    ]);
  });

  test('rejects isolated fragments, wrong promises in the same thread and negated promises', async () => {
    const evidence = 'The refund has not been processed.';
    const wrongQuote = 'I will not send that file.';
    model([
      { source: 0, quote: refund, completedBy: 1, evidence: 'processed.' },
      { source: 0, quote: proposal, completedBy: 2, evidence: 'Proposal attached.' },
      { source: 3, quote: wrongQuote },
    ]);
    const entries = [
      { ...message(refund), open: 'previous' },
      message(evidence, '2'),
      message('Proposal attached.', '3'),
      message(wrongQuote, '4'),
    ];
    expect(await analyseCommitments(entries, 'key', 'model')).toEqual([]);
  });

  test('can discover and close a promise within one batch', async () => {
    const evidence = 'I have attached the proposal.';
    model([{ source: 0, quote: proposal, completedBy: 1, evidence }]);
    expect(
      await analyseCommitments([message(proposal), message(evidence, '2')], 'key', 'model'),
    ).toMatchObject([{ completedBy: '2' }]);
  });
});
