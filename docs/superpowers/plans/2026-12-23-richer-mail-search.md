# Richer Mail Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Mail search and saved views understand OR/NOT/grouping, is:starred/unread/read, larger:/smaller:, filename:.

**Architecture:** One parser (`mailQuery.js`) turns the query into a tree. Text-free subtrees compile to a single Meilisearch filter. OR across free text expands into at most 8 branches, run as one federated multi-search on the messages index (same-index duplicates are merged by Meilisearch, verified on v1.58). Plain AND queries stay one index request.

**Tech Stack:** Cloudflare Workers, Meilisearch v1.58, Postgres, Vue 3 (Cookie-Web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-23-richer-mail-search-design.md`

## Global Constraints

- At most 8 text branches; beyond that: "This search has too many OR alternatives. Simplify it."
- Sizes: 1024-based K/KB, M/MB, G/GB, or bytes. larger: means `>`, smaller: means `<`.
- Only uppercase OR/NOT are operators; `|`, `-term`, `!term`, `(`, `)` outside quotes.
- A malformed query → 400 `{error, code: 'invalid_query'}`.
- Unknown `key:value` tokens stay free text in search, but saved views reject them.

## Review Focus

1. Ordinary text that looks like syntax, such as `re:meeting`, `e-mail`, `C++`, `smile :)` or an http URL: search for the words and don't error, except an unbalanced paren.
2. `NOT` with nothing after it, or `OR` at the start or end: a clear error, not a crash.
3. A message with no `raw_size` and no attachments: `smaller:1M` matches it (size 0), and `larger:` doesn't.
4. scope=all with OR or the new operators: the documents, tasks, events and files legs are dropped, never run with operators ignored.
5. Saved views that were valid under the old rules stay valid.

## Tasks

### Task 1: Parser and compiler (Cookie-Worker `workers/cookie-web-search/src/mailQuery.js`)

- `parseMailQuery(raw) -> {ok: true, ast, unknownOperators: string[]} | {ok: false, error}`
- `compileMailQuery(ast) -> {ok: true, branches: {q: string, filter: string|undefined}[], simple: {text, filters}|null} | {ok: false, error}`
  `simple` is non-null only for a pure conjunction of positive legacy terms (the old parseFederatedSearchQuery shape), so the other legs keep today's behaviour.
- Literal filter builder `messageFilterLiteral(key, value)` in `shared/meili.js`; refactor `meiliMessageFilter` onto it.
- Tests: `test/mailQuery.test.js` covers precedence, NNF, branch expansion and the cap, every operator and error, and Review Focus items 1–3.

### Task 2: Index fields (Cookie-Worker `shared/meili/messages.js`, `shared/meiliSync.js`)

- `size_bytes` = COALESCE(raw_size, sum of attachment size_bytes, 0). `attachment_terms` = lowercased full names, extensions and name words.
- Both filterable; the sync SELECTs supply `raw_size` and `attachment_names`.

### Task 3: Search and saved views (Cookie-Worker `search.js`, `savedViews.js`)

- The unscoped and scoped mail legs use the compiled branches. One branch uses the existing calls; several use federatedSearch units on MESSAGES_INDEX. Verified pagination takes the unit list.
- Other legs run only when `simple` is set.
- savedQueryError is built on the parser: refuse in:, unknown operators and parse errors; drop "use once".

### Task 4: Cookie-Web

- Mirror the parser plus a JS evaluator in `scripts/localApi/`. Show the search store's `invalid_query` message. Update the SavedViewEditor hint, and the notice shown by mailboxSearch.

### Task 5: Cookie-Docs operator reference.

### Rollout

Merge the Worker PR, then deploy the sync Workers (one first, check real traffic). Run Search Reindex for messages, which applies the settings. Then deploy cookie-web-search, then merge Web and Docs.
