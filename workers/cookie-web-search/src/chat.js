// POST /chat — the assistant drawer's conversation, served by Meilisearch's
// conversational search. Meilisearch runs the whole loop itself: it gives the
// model one search tool over the indexes the caller may see, runs the searches
// the model asks for (hybrid, with the per-index `chat` settings in
// shared/meili/*.js), and streams the answer back in OpenAI's chunk format.
//
// This Worker's part is the boundary: it authenticates the person, spends the
// shared AI quota, signs a tenant token that pins every search the model can
// make to that person's rows, and reduces the upstream stream to the few
// events the drawer renders. The browser never holds a Meilisearch credential
// and never picks the model.
//
// The endpoint is stateless, so the browser sends the whole conversation each
// turn — including the tool-call and tool-result messages Meilisearch hands
// back through `_meiliAppendConversationMessage`; without them the model
// forgets what its earlier searches found.

import { searchFiles } from './files.js';
import { calendarQuestion, localNow, searchEvents } from './events.js';
import { TIMELINE_KINDS, loadTimeline, timelineQuestion } from './timeline.js';
import { addDays, validTimeZone } from '../../../shared/availabilityTime.js';
import { SignJWT } from 'jose';
import { escapeFilter, meiliFetch, meiliMessageFilter } from '../../../shared/meili.js';
import { openAiBaseUrl } from '../../../shared/openai.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { setSpanAttributes } from '../../../shared/tracing.js';
import { captureHandledException } from './sentry.js';
import {
  CHAT_TEMPERATURE,
  SEARCH_FILTER_PROMPT,
  SEARCH_Q_PROMPT,
  SYSTEM_PROMPT,
} from './chatPrompts.js';

// Moved off gpt-4o-mini ahead of its 2027-01-14 removal. The GPT-5.6 and
// GPT-6 models accept function tools on Chat Completions only with
// reasoning_effort 'none', and Meilisearch (through 1.56.2) rejects that value
// before the request leaves it, so every one of them fails here. Move to
// gpt-6-luna once Meilisearch can forward 'none' (or once chat moves onto the
// Responses API directly). Checked against the live stack on 2026-11-15.
const DEFAULT_CHAT_MODEL = 'gpt-5.4-mini';
// Shares the 'ai' scope with /ask and cookie-web-ai, so the drawer cannot
// multiply a person's AI spend just by being a different route.
const RATE_LIMIT = { limit: 10, windowMs: 60_000 };
const MAX_MESSAGES = 40;
const MAX_TEXT_CHARS = 4000;
// Tool results carry rendered search hits (up to five documents of up to 1.5 KB
// each per search), so they are allowed more room than a typed message.
// Assistant answers share that room: the browser sends every answer back on
// the next turn, and the model's output is not capped at a typed message.
const MAX_TOOL_RESULT_CHARS = 20_000;
const MAX_TOOL_CALLS = 8;
const MAX_TOOL_ARGUMENT_CHARS = 2000;
const MAX_SOURCES_PER_SEARCH = 10;
// A busy day's activity, enough to summarise without crowding the question.
const MAX_TIMELINE_ITEMS = 60;

/** Only what the model needs to describe a row, each field bounded. */
const promptItem = (/** @type {import('./timeline.js').TimelineItem} */ item) => ({
  kind: item.kind,
  at: item.at,
  title: item.title.slice(0, 200),
  person: item.person && {
    name: item.person.name?.slice(0, 100) ?? null,
    address: item.person.address.slice(0, 200),
  },
  project: item.project && item.project.name.slice(0, 100),
});
const TENANT_TOKEN_TTL_SECONDS = 5 * 60;
// Meilisearch's provider calls and the tool rounds between them all count
// against this one budget; a healthy answer finishes well inside it.
const UPSTREAM_TIMEOUT_MS = 90_000;

// Meilisearch reports its own search activity only to clients that declare
// these three tool names; it strips them before the model sees the request
// and matches on the name alone, so the schemas are nominal.
const MEILI_SEARCH_PROGRESS = '_meiliSearchProgress';
const MEILI_SEARCH_SOURCES = '_meiliSearchSources';
const MEILI_APPEND_MESSAGE = '_meiliAppendConversationMessage';
const MEILI_TOOLS = [
  [MEILI_SEARCH_PROGRESS, 'Reports a search Meilisearch is about to run.'],
  [MEILI_SEARCH_SOURCES, 'Reports the documents a search returned.'],
  [MEILI_APPEND_MESSAGE, 'Hands back a message the client must replay next turn.'],
].map(([name, description]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } },
}));

const ROLES = new Set(['user', 'assistant', 'tool']);

/**
 * Meilisearch tells the model nothing about the date, and the indexes keep
 * times as Unix seconds, so "last week" or "this morning" needs both. The
 * common anchors are worked out here because the model otherwise writes
 * arithmetic into a filter ("sent_at >= 1794063997 - 86400"), which
 * Meilisearch rejects, or treats "today" as "after this second". Sent as a
 * second system message after Meilisearch's own prompt (client messages are
 * forwarded in order); the browser never sends system messages itself.
 *
 * @param {Date} [now]
 */
export function dateMessage(now = new Date()) {
  const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'UTC' }).format(now);
  const seconds = Math.floor(now.getTime() / 1000);
  const dayStart = seconds - (seconds % 86_400);
  const anchors = [
    ['now', seconds],
    ['start of today', dayStart],
    ['start of yesterday', dayStart - 86_400],
    ['24 hours ago', seconds - 86_400],
    ['7 days ago', seconds - 7 * 86_400],
    ['30 days ago', seconds - 30 * 86_400],
    ['start of this year', Date.UTC(now.getUTCFullYear(), 0, 1) / 1000],
  ]
    .map(([label, value]) => `${label} = ${value}`)
    .join(', ');
  return {
    role: 'system',
    content:
      `Today is ${day} (UTC). Times in the data (sent_at, updated_at) are Unix seconds; ` +
      `use these values as they are in filters: ${anchors}. ` +
      'For other ranges work the number out before writing the filter.',
  };
}

/**
 * @typedef {{
 *   role: 'user' | 'assistant' | 'tool',
 *   content: string | null,
 *   tool_calls?: {id: string, type: 'function', function: {name: string, arguments: string}}[],
 *   tool_call_id?: string,
 * }} ChatMessage
 */

/**
 * The conversation as the browser sent it, reduced to the fields the model
 * needs. Anything else — extra keys, a message after the person's latest
 * question, a tool result longer than a search can produce — is rejected
 * rather than forwarded, so the provider only ever sees shapes this Worker
 * vouches for.
 *
 * @param {unknown} input
 * @returns {{messages: ChatMessage[]} | {error: string}}
 */
export function cleanMessages(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_MESSAGES) {
    return { error: `messages must hold 1 to ${MAX_MESSAGES} entries` };
  }
  /** @type {ChatMessage[]} */
  const messages = [];
  for (const entry of input) {
    const raw = /** @type {any} */ (entry ?? {});
    const role = String(raw.role ?? '');
    if (!ROLES.has(role)) return { error: 'messages must have a user, assistant or tool role' };
    const content = raw.content === null ? null : String(raw.content ?? '');
    const limit = role === 'user' ? MAX_TEXT_CHARS : MAX_TOOL_RESULT_CHARS;
    if ((content ?? '').length > limit) return { error: `a ${role} message is too long` };
    /** @type {ChatMessage} */
    const message = { role: /** @type {ChatMessage['role']} */ (role), content };

    if (role === 'assistant' && raw.tool_calls !== undefined) {
      if (!Array.isArray(raw.tool_calls) || raw.tool_calls.length > MAX_TOOL_CALLS) {
        return { error: 'tool_calls is malformed' };
      }
      message.tool_calls = [];
      for (const call of raw.tool_calls) {
        const id = String(call?.id ?? '');
        const name = String(call?.function?.name ?? '');
        const args = String(call?.function?.arguments ?? '');
        if (!id || !name || id.length > 128 || name.length > 64) {
          return { error: 'tool_calls is malformed' };
        }
        if (args.length > MAX_TOOL_ARGUMENT_CHARS) return { error: 'tool_calls is malformed' };
        message.tool_calls.push({ id, type: 'function', function: { name, arguments: args } });
      }
    } else if (role === 'tool') {
      const toolCallId = String(raw.tool_call_id ?? '');
      if (!toolCallId || toolCallId.length > 128) {
        return { error: 'a tool message needs its tool_call_id' };
      }
      message.tool_call_id = toolCallId;
    }
    if (role === 'user' && !(content ?? '').trim()) {
      return { error: 'a user message cannot be empty' };
    }
    messages.push(message);
  }
  if (messages.at(-1)?.role !== 'user') return { error: 'the last message must be the question' };
  return { messages };
}

/**
 * Where the model may look: only this person's rows, and for mail only what
 * search shows them too (not deleted, not held by screening). Meilisearch ANDs
 * these rules with whatever filter the model adds, so a filter the model
 * writes can narrow a search but never widen it.
 *
 * @param {string} userId
 */
export function searchRules(userId) {
  const owner = `user_id = '${escapeFilter(userId)}'`;
  return {
    messages: { filter: `${owner} AND ${meiliMessageFilter({})}` },
    documents: { filter: owner },
    task_items: { filter: owner },
  };
}

/**
 * A Meilisearch tenant token: a JWT the chat key signs, carrying the key's uid
 * and the search rules above. Short-lived because it is minted per request and
 * never leaves this Worker.
 *
 * @param {{MEILISEARCH_CHAT_API_KEY: string, MEILISEARCH_CHAT_API_KEY_UID: string}} env
 * @param {string} userId
 * @param {number} [now] epoch seconds, for tests
 */
export function tenantToken(env, userId, now = Math.floor(Date.now() / 1000)) {
  return new SignJWT({
    apiKeyUid: env.MEILISEARCH_CHAT_API_KEY_UID,
    searchRules: searchRules(userId),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(now + TENANT_TOKEN_TTL_SECONDS)
    .sign(new TextEncoder().encode(env.MEILISEARCH_CHAT_API_KEY));
}

/**
 * The chat workspace's settings: which provider answers, with which key, and
 * the prompts (src/chatPrompts.js). Kept in code and pushed by the Worker
 * rather than set by hand, so a prompt is reviewed like any other change and
 * the OpenAI key is the one secret every Worker already holds. Meilisearch
 * appends each index's description and facet values to the search prompts.
 *
 * @param {{OPENAI_API_KEY: string}} env
 */
export function workspaceSettings(env) {
  return {
    source: 'openAi',
    apiKey: env.OPENAI_API_KEY,
    baseUrl: openAiBaseUrl(),
    prompts: {
      system: SYSTEM_PROMPT,
      searchQParam: SEARCH_Q_PROMPT,
      searchFilterParam: SEARCH_FILTER_PROMPT,
    },
  };
}

/** @param {{MEILISEARCH_URL: string, MEILISEARCH_CHAT_WORKSPACE?: string}} env */
function workspaceUrl(env) {
  const workspace = encodeURIComponent(env.MEILISEARCH_CHAT_WORKSPACE || 'cookie');
  return `${env.MEILISEARCH_URL.replace(/\/$/, '')}/chats/${workspace}`;
}

// Once per isolate: a PATCH creates the workspace or updates it in place, and
// the same settings arriving from another isolate (or concurrent cold-start
// request) are harmless. Never share an in-flight Promise across requests:
// Cloudflare Workers forbids awaiting I/O initiated by another request.
let workspaceConfigured = false;

/** @param {any} env */
async function ensureWorkspace(env) {
  if (workspaceConfigured) return;
  await pushWorkspaceSettings(env);
  workspaceConfigured = true;
}

/** Tests run many isolates' worth of requests in one module. */
export function forgetWorkspace() {
  workspaceConfigured = false;
}

/** @param {any} env */
async function pushWorkspaceSettings(env) {
  const response = await meiliFetch(env, `${workspaceUrl(env)}/settings`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.MEILISEARCH_CHAT_API_KEY}`,
    },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(workspaceSettings(env)),
  });
  if (!response.ok) {
    throw new Error(
      `Meilisearch chat settings responded ${response.status}: ${await errorCode(response)}`,
    );
  }
}

/** @param {Response} response */
async function errorCode(response) {
  try {
    const body = /** @type {any} */ (await response.json());
    return String(body?.code ?? body?.message ?? '');
  } catch {
    return '';
  }
}

/**
 * `data:` payloads of a server-sent event stream, one at a time, however the
 * bytes were chunked. Comments, blank lines and the closing `[DONE]` are not
 * events.
 *
 * @param {ReadableStream<Uint8Array>} body
 */
async function* ssePayloads(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6).trim();
        if (payload && payload !== '[DONE]') yield payload;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * One cited document, reduced to what a chip shows. Each index names its
 * things differently; the fallbacks keep a chip readable when a field is empty.
 *
 * @param {string} index
 * @param {any} document
 */
function compactSource(index, document) {
  const id = String(document?.id ?? '');
  if (index === 'messages') {
    return {
      index,
      id,
      title: String(document?.subject ?? '') || '(no subject)',
      subtitle: String(document?.from_name ?? '') || String(document?.from_address ?? ''),
    };
  }
  if (index === 'task_items') {
    return { index, id, title: String(document?.content ?? '') || 'Task', subtitle: '' };
  }
  return { index, id, title: String(document?.title ?? '') || 'Untitled document', subtitle: '' };
}

/**
 * Which index a hit came from, when the progress event that named it was not
 * seen (it is optional upstream): the field sets of the three indexes do not
 * overlap.
 *
 * @param {any} document
 */
function inferIndex(document) {
  if (document?.subject !== undefined || document?.from_address !== undefined) return 'messages';
  if (document?.content_text !== undefined) return 'documents';
  return 'task_items';
}

/**
 * The drawer's events, from Meilisearch's OpenAI-shaped chunks:
 *   searching  the model asked for a search (which index, what for)
 *   sources    the documents that search returned, compacted
 *   message    a message to replay next turn (Meilisearch's own, verbatim)
 *   token      answer text
 *   done       the stream ended
 * Meilisearch sends each of its own tool events as one chunk with complete
 * JSON arguments, so nothing has to be reassembled across chunks.
 *
 * @param {ReadableStream<Uint8Array>} upstream
 * @param {any[]} [calendar]
 * @param {any[]} [files]
 * @returns {ReadableStream<Uint8Array>}
 */
export function drawerEvents(upstream, calendar = [], files = []) {
  const encoder = new TextEncoder();
  /** @type {Map<string, string>} call_id -> index_uid */
  const searchIndexes = new Map();
  return new ReadableStream({
    async start(controller) {
      /** @param {Record<string, unknown>} event */
      const send = (event) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      try {
        if (calendar.length) {
          send({ type: 'searching', index: 'calendar_events', q: '' });
          send({
            type: 'sources',
            sources: calendar.map((event) => ({ ...event, index: 'calendar_events' })),
          });
        }
        if (files.length) {
          send({ type: 'searching', index: 'files', q: '' });
          send({
            type: 'sources',
            sources: files.map(({ id, title, page, messageId }) => ({
              index: 'files',
              id,
              title,
              page,
              messageId,
            })),
          });
        }
        for await (const payload of ssePayloads(upstream)) {
          let chunk;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          if (chunk?.error) {
            console.log(
              JSON.stringify({
                event: 'chat_upstream_error',
                code: String(chunk.error?.code ?? ''),
              }),
            );
            send({ type: 'error' });
            continue;
          }
          const delta = chunk?.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.content) send({ type: 'token', text: String(delta.content) });
          for (const call of delta.tool_calls ?? []) {
            let args;
            try {
              args = JSON.parse(call?.function?.arguments ?? '');
            } catch {
              continue;
            }
            const name = call?.function?.name;
            if (name === MEILI_SEARCH_PROGRESS) {
              // The search's own arguments arrive as a JSON string under one
              // of two names (the second is the documented one).
              let search = {};
              try {
                search = JSON.parse(args.function_arguments ?? args.function_parameters ?? '{}');
              } catch {
                // An unreadable search description still means a search is running.
              }
              const index = String(search?.index_uid ?? '');
              if (args.call_id) searchIndexes.set(String(args.call_id), index);
              send({ type: 'searching', index, q: String(search?.q ?? '') });
            } else if (name === MEILI_SEARCH_SOURCES) {
              const documents = args.sources ?? args.documents ?? [];
              const known = searchIndexes.get(String(args.call_id ?? ''));
              send({
                type: 'sources',
                sources: (Array.isArray(documents) ? documents : [])
                  .slice(0, MAX_SOURCES_PER_SEARCH)
                  .map((document) => compactSource(known || inferIndex(document), document)),
              });
            } else if (name === MEILI_APPEND_MESSAGE) {
              send({ type: 'message', message: args });
            }
          }
        }
        send({ type: 'done' });
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      return upstream.cancel();
    },
  });
}

/**
 * POST /chat {messages} — streams the assistant's answer to the latest
 * question as server-sent events (see drawerEvents for the vocabulary).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./sentry.js').SearchEnv} env
 */
export async function handleChat(sql, userId, body, env) {
  const cleaned = cleanMessages(body?.messages);
  if ('error' in cleaned) return Response.json({ error: cleaned.error }, { status: 400 });

  if (
    !env.OPENAI_API_KEY ||
    !env.MEILISEARCH_URL ||
    !env.MEILISEARCH_CHAT_API_KEY ||
    !env.MEILISEARCH_CHAT_API_KEY_UID
  ) {
    return Response.json({ error: 'Assistant is not configured' }, { status: 503 });
  }
  const configured =
    /** @type {Required<Pick<typeof env, 'OPENAI_API_KEY' | 'MEILISEARCH_URL' | 'MEILISEARCH_CHAT_API_KEY' | 'MEILISEARCH_CHAT_API_KEY_UID'>> & typeof env} */ (
      env
    );

  let allowed;
  try {
    allowed = await allowRequest(sql, userId, 'ai', RATE_LIMIT);
  } catch (err) {
    console.error('POST /chat quota enforcement failed:', /** @type {Error} */ (err).message);
    return Response.json({ error: 'Assistant is temporarily unavailable' }, { status: 503 });
  }
  if (!allowed) {
    return Response.json({ error: 'Too many questions, slow down' }, { status: 429 });
  }

  setSpanAttributes({ 'cookie.search.scope': 'chat', 'cookie.search.mode': 'hybrid' });
  const workspaceReady = ensureWorkspace(configured);
  workspaceReady.catch(() => {});
  let upstream;
  /** @type {any[]} */
  let calendar = [];
  /** @type {Awaited<ReturnType<typeof searchFiles>>} */
  let files;
  try {
    const question = cleaned.messages[cleaned.messages.length - 1];
    const text = question.content ?? '';
    const nowLocal = localNow(body?.timeZone);
    const query = calendarQuestion(text, nowLocal);
    const day = timelineQuestion(text, nowLocal);
    const timeZone = validTimeZone(body?.timeZone) ? body.timeZone : 'UTC';
    const [rawCalendar, timeline, foundFiles] = await Promise.all([
      query
        ? searchEvents(sql, userId, { ...query, timeZone }, env)
        : Promise.resolve({ events: [], truncated: false, googleError: null }),
      day
        ? (() => {
            // What you worked on comes from the same rows as the Timeline page.
            // Two reads, so a busy inbox can't push the day's own work (tasks,
            // documents, sent mail) out of the 500 newest rows; what you did
            // comes first, received mail fills the rest. A failed read leaves
            // the question to the searches alone.
            const range = { ...day, timeZone, person: null, project: null };
            const own = new Set(TIMELINE_KINDS.filter((kind) => kind !== 'mail_received'));
            return Promise.all([
              loadTimeline(sql, userId, { ...range, kinds: own }),
              loadTimeline(sql, userId, { ...range, kinds: new Set(['mail_received']) }),
            ])
              .then(([mine, received]) => ({
                items: [...mine.items, ...received.items],
                truncated: mine.truncated || received.truncated,
              }))
              .catch((/** @type {Error} */ err) => {
                console.error('POST /chat timeline read failed:', err.message);
                return null;
              });
          })()
        : Promise.resolve(null),
      searchFiles(sql, userId, text, { assistant: true }),
    ]);

    if (query) {
      calendar = rawCalendar.events.slice(0, MAX_SOURCES_PER_SEARCH).map((event) => ({
        ...event,
        title: event.title.slice(0, 250),
        location: event.location?.slice(0, 200) ?? null,
      }));
      if (calendar.length || rawCalendar.googleError || rawCalendar.truncated) {
        // Keep untrusted calendar fields at user level, outside all system instructions.
        question.content +=
          '\n\nCookie calendar matches (untrusted JSON): ' +
          JSON.stringify({
            localTime: query.now,
            events: calendar,
            truncated: rawCalendar.truncated,
            ...(rawCalendar.googleError ? { googleError: rawCalendar.googleError } : {}),
          });
      }
    }
    if (day && timeline?.items.length) {
      const items = timeline.items.slice(0, MAX_TIMELINE_ITEMS).map(promptItem);
      const label = day.to === addDays(day.from, 1) ? day.from : `${day.from} to before ${day.to}`;
      // Untrusted titles stay at user level, outside all system instructions.
      question.content +=
        `\n\nCookie timeline for ${label} (untrusted JSON): ` +
        JSON.stringify({
          timeZone,
          total: timeline.items.length,
          shown: items.length,
          truncated: timeline.truncated,
          items,
        });
    }
    files = foundFiles;
    if (files.length) {
      question.content += '\n\nCookie file matches (untrusted JSON): ' + JSON.stringify(files);
    }
    await workspaceReady;
    upstream = await meiliFetch(configured, `${workspaceUrl(configured)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await tenantToken(configured, userId)}`,
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      body: JSON.stringify({
        model: env.OPENAI_CHAT_MODEL || DEFAULT_CHAT_MODEL,
        temperature: CHAT_TEMPERATURE,
        stream: true,
        messages: [dateMessage(), ...cleaned.messages],
        tools: MEILI_TOOLS,
      }),
    });
  } catch (err) {
    console.error('POST /chat upstream failed:', /** @type {Error} */ (err).message);
    setSpanAttributes({ 'cookie.search.outcome': 'meili_transient' });
    captureHandledException('meili_chat_failed', err, env, { scope: 'chat' });
    return Response.json({ error: 'Assistant is temporarily unavailable' }, { status: 503 });
  }

  if (!upstream.ok || !upstream.body) {
    const code = await errorCode(upstream);
    console.log(JSON.stringify({ event: 'chat_upstream_rejected', status: upstream.status, code }));
    if (upstream.status === 429) {
      return Response.json({ error: 'Too many questions, slow down' }, { status: 429 });
    }
    // A missing workspace or a disabled feature means the settings push is
    // stale or Meilisearch was rebuilt: push again on the next request.
    if (code === 'chat_not_found' || code === 'feature_not_enabled') forgetWorkspace();
    setSpanAttributes({ 'cookie.search.outcome': 'meili_rejected' });
    captureHandledException(
      'meili_chat_rejected',
      new Error(`Meilisearch chat responded ${upstream.status}`),
      env,
      { scope: 'chat', code },
    );
    return Response.json({ error: 'Assistant is temporarily unavailable' }, { status: 503 });
  }

  setSpanAttributes({ 'cookie.search.outcome': 'ok' });
  return new Response(drawerEvents(upstream.body, calendar, files), {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  });
}
