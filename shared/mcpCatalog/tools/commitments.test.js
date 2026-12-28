import { describe, expect, test } from 'vitest';
import { tools } from './commitments.js';
import { byName, fakeApi } from '../../test/mcpCatalog.js';

const COMMITMENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

/** @param {string} name @param {any} args @param {any} api */
async function call(name, args, api) {
  const tool = byName(tools, name);
  const result = await tool.run(tool.inputSchema.parse(args), api);
  tool.outputSchema.parse(result);
  return result;
}

describe('commitments tools', () => {
  test('cookie_list_commitments lists commitments and filters by status and limit', async () => {
    const api = fakeApi();
    const rows = [
      {
        id: COMMITMENT,
        status: 'open',
        quote: 'I will send the contract by Friday.',
        dueOn: '2026-12-04',
        autoCompleted: false,
        taskId: null,
        message: { id: 'msg-1', subject: 'Contract' },
      },
      {
        id: OTHER,
        status: 'completed',
        quote: 'I will share the notes.',
        dueOn: null,
        autoCompleted: true,
        taskId: null,
        message: { id: 'msg-2', subject: 'Notes' },
      },
    ];
    api.messages.get.mockResolvedValue({ commitments: rows });

    const all = await call('cookie_list_commitments', {}, api);
    expect(api.messages.get).toHaveBeenCalledWith('/messages/commitments');
    expect(all).toEqual({ commitments: rows, total: 2 });

    const openOnly = await call('cookie_list_commitments', { status: 'open', limit: 1 }, api);
    expect(openOnly).toEqual({ commitments: [rows[0]], total: 1 });
  });

  test('cookie_update_commitment patches status', async () => {
    const api = fakeApi();
    api.messages.patch.mockResolvedValue({ id: COMMITMENT, status: 'completed' });

    const result = await call(
      'cookie_update_commitment',
      { id: COMMITMENT, status: 'completed' },
      api,
    );
    expect(api.messages.patch).toHaveBeenCalledWith('/messages/commitments', {
      id: COMMITMENT,
      status: 'completed',
    });
    expect(result).toEqual({ id: COMMITMENT, status: 'completed' });
  });

  test('cookie_refresh_commitments triggers a commitment scan', async () => {
    const api = fakeApi();
    api.messages.post.mockResolvedValue({ checked: 14, more: true });

    const result = await call('cookie_refresh_commitments', {}, api);
    expect(api.messages.post).toHaveBeenCalledWith('/messages/commitments');
    expect(result).toEqual({ checked: 14, more: true });
  });
});
