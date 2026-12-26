import { describe, expect, test, vi } from 'vitest';
import {
  generateWsTicket,
  InboxHubCore,
  isValidWsTicket,
  pushInboxLocal,
  safeCloseCode,
  WS_TICKET_TTL_MS,
} from '../src/inboxHub.js';

const USER_ID = '11111111-1111-1111-1111-111111111111';
const EVENT_ID = '22222222-2222-2222-2222-222222222222';

function createFakeCtx() {
  /** @type {Map<string, number>} */
  const tickets = new Map();
  /** @type {any[]} */
  const sockets = [];
  const acceptWebSocket = vi.fn((ws) => sockets.push(ws));
  const setWebSocketAutoResponse = vi.fn();
  const sql = {
    exec: vi.fn((/** @type {string} */ query, /** @type {any[]} */ ...args) => {
      if (query.includes('CREATE TABLE')) return { toArray: () => [] };
      if (query.startsWith('DELETE FROM ws_tickets WHERE expires_at <=')) {
        const [now] = args;
        for (const [k, exp] of tickets) if (exp <= now) tickets.delete(k);
        return { toArray: () => [] };
      }
      if (query.startsWith('INSERT OR REPLACE INTO ws_tickets')) {
        const [ticket, exp] = args;
        tickets.set(ticket, exp);
        return { toArray: () => [] };
      }
      if (query.includes('ORDER BY expires_at DESC LIMIT')) {
        const [limit] = args;
        const keep = new Set(
          [...tickets.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([k]) => k),
        );
        for (const k of tickets.keys()) if (!keep.has(k)) tickets.delete(k);
        return { toArray: () => [] };
      }
      if (query.includes('DELETE FROM ws_tickets WHERE ticket = ? AND expires_at > ?')) {
        const [ticket, now] = args;
        const exp = tickets.get(ticket);
        if (exp !== undefined && exp > now) {
          tickets.delete(ticket);
          return { toArray: () => [{ ticket }] };
        }
        return { toArray: () => [] };
      }
      throw new Error(`Unexpected SQL: ${query}`);
    }),
  };
  return {
    tickets,
    sockets,
    acceptWebSocket,
    setWebSocketAutoResponse,
    ctx: /** @type {any} */ ({
      storage: { sql },
      acceptWebSocket,
      getWebSockets: () => sockets,
      setWebSocketAutoResponse,
      blockConcurrencyWhile: (fn) => fn(),
    }),
  };
}

function createHub(now = () => 1_000_000) {
  const fake = createFakeCtx();
  const autoPairs = [];
  const hub = new InboxHubCore(fake.ctx, {
    now,
    createPair: () => [
      /** @type {any} */ ({ side: 'client' }),
      /** @type {any} */ ({ side: 'server', send: vi.fn(), close: vi.fn() }),
    ],
    createAutoResponsePair: (req, res) => {
      const pair = { req, res };
      autoPairs.push(pair);
      return pair;
    },
  });
  return { ...fake, hub, autoPairs };
}

describe('ticket helpers', () => {
  test('generates 64-char lowercase hex tickets', () => {
    const t = generateWsTicket();
    expect(isValidWsTicket(t)).toBe(true);
    expect(isValidWsTicket('short')).toBe(false);
    expect(isValidWsTicket(t.toUpperCase())).toBe(false);
  });

  test('normalizes reserved WebSocket close codes to 1000', () => {
    expect(safeCloseCode(1000)).toBe(1000);
    expect(safeCloseCode(4001)).toBe(4001);
    expect(safeCloseCode(1005)).toBe(1000);
    expect(safeCloseCode(1006)).toBe(1000);
  });
});

describe('InboxHubCore', () => {
  test('registers ping/pong auto-response on construction', () => {
    const { autoPairs, setWebSocketAutoResponse } = createHub();
    expect(setWebSocketAutoResponse).toHaveBeenCalledOnce();
    expect(autoPairs).toEqual([{ req: 'ping', res: 'pong' }]);
  });

  test('issues single-use tickets that expire after TTL', () => {
    let time = 1_000_000;
    const { hub } = createHub(() => time);
    const ticket = generateWsTicket();

    expect(hub.issueTicket(ticket)).toBe(true);
    expect(hub.consumeTicket(ticket)).toBe(true);
    expect(hub.consumeTicket(ticket)).toBe(false);

    const expired = generateWsTicket();
    expect(hub.issueTicket(expired)).toBe(true);
    time += WS_TICKET_TTL_MS;
    expect(hub.consumeTicket(expired)).toBe(false);
  });

  test('broadcasts normalized pings and closes dead sockets', () => {
    const { hub, sockets } = createHub();
    const alive = { send: vi.fn(), close: vi.fn() };
    const dead = {
      send: vi.fn(() => {
        throw new Error('broken pipe');
      }),
      close: vi.fn(),
    };
    sockets.push(alive, dead);

    expect(hub.broadcast({ op: 'INSERT', event_id: EVENT_ID, extra: 'ignored' })).toBe(1);
    expect(alive.send).toHaveBeenCalledWith(JSON.stringify({ op: 'INSERT', event_id: EVENT_ID }));
    expect(dead.close).toHaveBeenCalledWith(1011, 'send failed');
    expect(hub.broadcast({ op: 'INVALID' })).toBe(0);
  });

  test('validates upgrade requests before accepting WebSocket', () => {
    const { hub, acceptWebSocket } = createHub();
    const ticket = generateWsTicket();
    hub.issueTicket(ticket);

    expect(hub.fetch(new Request('https://inbox-hub/other')).status).toBe(404);
    expect(
      hub.fetch(new Request(`https://inbox-hub/ws?ticket=${ticket}`, { method: 'POST' })).status,
    ).toBe(405);
    expect(hub.fetch(new Request(`https://inbox-hub/ws?ticket=${ticket}`)).status).toBe(426);
    expect(
      hub.fetch(
        new Request(`https://inbox-hub/ws?ticket=${generateWsTicket()}`, {
          headers: { Upgrade: 'websocket' },
        }),
      ).status,
    ).toBe(401);

    // Note: Node's Response constructor rejects status 101, so test that
    // consumeTicket ran and acceptWebSocket was called before returning 101.
    expect(() =>
      hub.fetch(
        new Request(`https://inbox-hub/ws?ticket=${ticket}`, {
          headers: { Upgrade: 'websocket' },
        }),
      ),
    ).toThrow();
    expect(acceptWebSocket).toHaveBeenCalledOnce();
    expect(hub.consumeTicket(ticket)).toBe(false);
  });
});

describe('pushInboxLocal', () => {
  test('calls INBOX_HUB.getByName(userId).broadcast(payload)', async () => {
    const broadcast = vi.fn(async () => 1);
    const getByName = vi.fn(() => ({ broadcast }));
    expect(
      await pushInboxLocal({ INBOX_HUB: { getByName } }, USER_ID, {
        op: 'REMINDER',
        event_id: EVENT_ID,
      }),
    ).toBe(true);
    expect(getByName).toHaveBeenCalledWith(USER_ID);
    expect(broadcast).toHaveBeenCalledWith({ op: 'REMINDER', event_id: EVENT_ID });
  });
});
