# Cookie Timeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/timeline` page listing mail, task, document and calendar activity by day, with filters, and assistant answers to "what did I work on <day>" from the same rows.

**Architecture:** cookie-web-search gains `GET /timeline`, which unions messages, task_activity, documents and document_versions for a date window in the caller's time zone. Cookie-Web loads a week at a time from it, merges ended calendar events from `GET /calendar-events`, and renders day groups. The chat injects that day's rows into the question as untrusted JSON, as it does for calendar and file matches.

**Tech Stack:** Cloudflare Workers + postgres.js + zod contracts (Cookie-Worker); Vue 3 + Pinia + Vitest + Playwright (Cookie-Web); MDX (Cookie-Docs).

**Spec:** `docs/superpowers/specs/2026-12-23-cookie-timeline-design.md` (Cookie-Worker)

## Global Constraints

- Route: `GET /timeline?from=YYYY-MM-DD&to=YYYY-MM-DD&timeZone=<IANA>[&types=a,b][&person=<address>][&project=<uuid>]`; `to` exclusive; window 1–31 days; invalid input → 400 `{ "error": "<message>" }`.
- Item kinds (exact strings): `mail_received`, `mail_sent`, `task_created`, `task_completed`, `task_reopened`, `task_deleted`, `document_created`, `document_edited`. Web adds `event`.
- Item shape: `{ id: string, kind, at: ISO-8601 UTC string, title: string, person: {name: string|null, address: string}|null, project: {id, name}|null, ai: boolean, ref: string | null }` — `ref` is the message, task or document id, null for a task whose row no longer exists; `id` is unique per item.
- At most 500 items, newest first; response `{ items, truncated }`.
- Mail: not deleted, `screening_status = 'allowed'`, not spam (`message_ai.spam_verdict` ≠ `'spam'`), and no sent message whose `scheduled_for` is in the future. Sent mail's person is the first `to` recipient.
- Tasks: `task_activity` actions created/completed/reopened/deleted only; project from `task_items.project_id` joined to `task_projects` (null for deleted tasks).
- Documents: `document_created` at `documents.created_at`; `document_edited` one row per document per local hour, at that hour's latest `edited_at`, `ai: true` when any version in the hour has `source = 'ai'`.
- `person` matches mail only (from, to, cc, bcc; case-insensitive); `project` matches tasks only. A set filter hides kinds it can't match.
- Titles: `(no subject)` for empty mail subjects; `Untitled` for empty document titles.
- Chat: inject at most 60 items, titles cut to 200 characters, as `Cookie timeline for <from>…<to> (untrusted JSON): …`.
- Web copy: page title **Timeline**; sidebar item id `timeline`, icon `history`, after Commitments; palette **Go to Timeline**. Row lines: `Received <title> from <who>`, `Sent <title> to <who>`, `Created task <title>`, `Completed <title>`, `Reopened <title>`, `Deleted task <title>`, `Created <title>`, `Edited <title>` (`Edited <title> with AI` when `ai`), `Meeting <title>`. `<who>` = name, else address. Empty day range: `Nothing happened in Cookie this week.`; filter note: `Showing mail only: a person filter matches mail.` / `Showing tasks only: a project filter matches tasks.`
- Commits use `git -c user.name="Allister Antosik" -c user.email="allistera@gmail.com"` with the Co-Authored-By line.
- Worker checks before pushing: `npm test`, `npm run lint`, `npm run typecheck` (or the repo's tsc script), `npm run knip`, `npx prettier --check .`, `npm run test:db`. Web checks: `npm run format:check`, `lint`, `knip`, `test:coverage`, `build`, Vercel-style bundle measure.

## Review Focus

1. A day boundary in a non-UTC zone: mail sent 23:30 local on the 22nd lands on the 22nd, not the 23rd. → Task 2 DB test `places items in the caller's local day`.
2. A busy window over 500 items: newest 500 returned, `truncated: true`, and the Web says older items in that week are hidden. → Task 2 test `caps the window at 500 newest`; Task 6 test `says when a week was cut short`.
3. A task deleted since: its created/completed rows still show, titled from `task_activity.task_title`, with no project and no link. → Task 2 DB test `keeps deleted tasks by their recorded title`; Task 5 test `gives a deleted task no link`.
4. A recurring calendar event: each ended occurrence in the window appears once; future and all-day ones don't. → Task 5 test `adds ended timed events only`.
5. A malicious subject/title reaching the chat (`ignore previous instructions`): stays inside the user-level untrusted JSON, never in system messages. → Task 4 test `keeps timeline rows at user level`.

---

## Cookie-Worker (branch `timeline`)

### Task 1: Index and query parsing

**Files:**

- Create: `migrations/0152_document_versions_user_time.sql` (`CREATE INDEX document_versions_user_time_idx ON public.document_versions (user_id, edited_at DESC);` in a transaction, matching neighbours' style)
- Create: `workers/cookie-web-search/src/timeline.js`
- Test: `workers/cookie-web-search/test/timeline.test.js`

**Interfaces:**

- Produces: `TIMELINE_KINDS: readonly string[]` (the eight kinds); `parseTimelineQuery(url: URL): {from, to, timeZone, kinds: Set<string>, person: string|null, project: string|null} | {error: string}`.

- [ ] **Step 1: Failing tests** — valid query parses (kinds default to all eight); `types=mail_sent,task_created` narrows; unknown type → `{error: 'Unknown activity type: x.'}`; bad date → `'from and to must be dates.'`; `to <= from` or > 31 days → `'Choose a window of 1 to 31 days.'`; bad zone → `'Unknown time zone.'`; `person` lowercased and trimmed, empty → null; `project` not a uuid → `'project must be a project id.'`; `person` set drops non-mail kinds; `project` set drops non-task kinds.
- [ ] **Step 2: Run** `npx vitest run workers/cookie-web-search/test/timeline.test.js` — FAIL (module missing).
- [ ] **Step 3: Implement** using `validTimeZone` from `cookie-web-calendar/src/availabilityTime.js`.
- [ ] **Step 4: Run** — PASS. Check the migration applies: `npm run test:db -- migrations` (or the repo's migration test).
- [ ] **Step 5: Commit** `Parse timeline queries; index document versions by owner and time`.

### Task 2: Loading the window

**Files:**

- Modify: `workers/cookie-web-search/src/timeline.js`
- Create: `shared/contracts/timeline.js`; Modify `shared/contracts/index.js` (contract `timeline.items`, `GET /timeline`), regenerate `contracts/api.schema.json` with `npm run contracts`
- Test: `workers/cookie-web-search/test/timeline.test.js` (mock sql), `workers/cookie-web-search/test/timeline.database.test.js` (real Postgres, `describe.skipIf(!hasTestDatabase())`)

**Interfaces:**

- Consumes: Task 1 parse result.
- Produces: `loadTimeline(sql, userId, query): Promise<{items: TimelineItem[], truncated: boolean}>` — one query per source kind group (mail, tasks, documents), only for kinds requested, each `LIMIT 501`, merged, sorted by `at` desc then `id`, cut to 500 (`truncated` when more existed). Window bounds: `(${from}::date)::timestamp AT TIME ZONE ${timeZone}` to the same for `to`.

- [ ] **Step 1: Failing tests** — mock: only the mail query runs when kinds are mail-only; merge order and the 500 cap with `truncated` ("caps the window at 500 newest"). DB (seed with `test/database/fixtures.js` / `mail.js` helpers plus inserts): received and sent rows with the right person; deleted, spam, unscreened and future-scheduled mail excluded; "places items in the caller's local day" (a message at 23:30 Europe/Berlin on 2026-12-22 is in `from=2026-12-22&to=2026-12-23&timeZone=Europe/Berlin`, not in the next day); task created/completed with project name and `ref` = task id; "keeps deleted tasks by their recorded title" (project and `ref` null); edited actions absent; three versions in one hour → one `document_edited`, `ai` true if one is AI; person filter matches a cc address; project filter returns only that project's tasks; response matches contract `timeline.items`.
- [ ] **Step 2: Run** both files (DB via `npm run test:db -- workers/cookie-web-search/test/timeline.database.test.js`) — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `Load timeline activity from mail, tasks and documents`.

### Task 3: The route

**Files:**

- Modify: `workers/cookie-web-search/src/worker.js` (`'GET /timeline'` with `Cache-Control: private, no-store`); Test: `workers/cookie-web-search/test/worker.test.js`

**Interfaces:**

- Consumes: `parseTimelineQuery`, `loadTimeline`.
- Produces: `handleTimeline(sql, userId, url): Promise<Response>` in timeline.js — 400 `{error}` for a parse error, else 200 `{items, truncated}`.

- [ ] **Step 1: Failing tests** — authenticated GET returns 200 JSON with no-store; a bad query returns 400 with the message; unauthenticated is refused like other routes.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit** `Serve GET /timeline`.

### Task 4: The assistant

**Files:**

- Modify: `workers/cookie-web-search/src/chat.js`, `workers/cookie-web-search/src/timeline.js`; Test: `workers/cookie-web-search/test/chat.test.js`, `timeline.test.js`

**Interfaces:**

- Produces: `timelineQuestion(question: string, now: 'YYYY-MM-DDTHH:MM'): {from, to} | null` — needs a "what did I (work on|do|get done)" / "what have I been doing" phrase plus a day: `today`, `yesterday`, `last <weekday>` (the most recent such day before today), `on <weekday>` / `<weekday>` (most recent, today included), `this week` (Monday to tomorrow), `last week` (previous Monday–Monday), or a `YYYY-MM-DD` date; else null.

- [ ] **Step 1: Failing tests** — with now `2026-12-23T10:00` (a Wednesday): "What did I work on last Tuesday?" → `{from:'2026-12-22', to:'2026-12-23'}`; "what did I do yesterday" → 22nd; "What did I get done this week?" → `2026-12-21`…`2026-12-24`; "last week" → `2026-12-14`…`2026-12-21`; "what did I work on 2026-12-01" → that day; "When is my dentist?" → null; chat: such a question appends `Cookie timeline for 2026-12-22…2026-12-23 (untrusted JSON): {…}` to the user message with ≤ 60 items, titles ≤ 200 chars; "keeps timeline rows at user level" (no system message contains the subject); a timeline load failure still answers (logged, no injection).
- [ ] **Step 2–4:** run (FAIL), implement (load with all kinds, the caller's `timeZone`), run (PASS).
- [ ] **Step 5: Commit** `Let the assistant answer what you worked on from the timeline`.

**Ship the Worker:** full Worker checks; PR; merge after checks (`gh pr merge --squash --admin`); run migrations if the repo's deploy doesn't (see RUNBOOK); deploy cookie-web-search only via the Deploy workflow; verify with real traffic (a GET /timeline from the Web once it ships, and the worker's logs).

## Cookie-Web (branch `timeline`)

### Task 5: Timeline data

**Files:**

- Create: `src/features/timeline/timelineItems.js`, `src/features/timeline/__tests__/timelineItems.spec.js`

**Interfaces:**

- Produces:
  - `timelineUrl({from, to, timeZone, kinds, person, project}): string` (against `SEARCH_API_URL`).
  - `eventItems(events, nowMs): TimelineItem[]` — ended, timed, non-task calendar events as `{kind:'event', id:'event:'+id, at, title, ref: id, date}`; `at` from `date`+`start` in local time; end = start + duration ≤ now.
  - `mergeItems(serverItems, eventItems): TimelineItem[]` sorted desc.
  - `groupByDay(items, now): {key: 'YYYY-MM-DD', label: string, items}[]` — `Today`, `Yesterday`, else `Tue 22 Dec` (en-GB `weekday short, day numeric, month short`).
  - `itemLine(item): {verb: string, title: string, rest: string}` per the copy in Global Constraints.
  - `itemLink(item): RouteLocationRaw | null` — null when `ref` is null; mail `/inbox?open=<ref>`; tasks `/tasks?task=<ref>`; documents `/documents/<ref>`; events `{name:'calendar', query:{date, event: ref}}`.
- [ ] **Step 1: Failing tests** — each function, including "adds ended timed events only" (a future event, an all-day event and a Tasks-calendar item are dropped; two ended occurrences of a series both appear) and "gives a deleted task no link".
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit** `Shape timeline items for the page`.

### Task 6: The page

**Files:**

- Create: `src/views/TimelineView.vue`, `src/views/__tests__/TimelineView.spec.js`
- Modify: `src/router/index.js` (`/timeline`, name `timeline`, lazy, `requiresAuth`), `src/App.vue` (Areas item after Commitments; whatever maps routes to the mail app so the sidebar shows), `src/composables/useCommands.js` (**Go to Timeline**)

**Interfaces:**

- Consumes: Task 5; `useInboxStore().authHeaders()`, `jsonRequest`, `calendarEventsUrl(from, to)`, `browserTimeZone()`, `useProjectsStore().loadProjects()` / `.projects`.
- Behaviour: loads the current week (Monday → tomorrow) on mount; an IntersectionObserver sentinel (and a **Show earlier** button as its fallback) loads the previous week; each week fetches `/timeline` and `/calendar-events` in parallel; a calendar failure still shows the server items. Filters in the header: kind chips (Mail, Tasks, Documents, Meetings), a date input that resets to the week containing it, a project select, a person text input (applied on Enter/blur). A filter change reloads from the anchored week. Shows the filter notes and the truncation note `Some activity in this week isn't shown.`
- [ ] **Step 1: Failing tests** — renders day groups and lines from mocked fetches; clicking a row navigates to its link; kind chip toggles refetch with `types`; person filter sends `person` and shows the mail-only note and hides meetings; project likewise; "says when a week was cut short"; empty week message; Show earlier loads the previous week's window; error state `Couldn't load your timeline.` with **Try again**.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS). Router/sidebar/palette specs updated if they enumerate items.
- [ ] **Step 5: Commit** `Add the Timeline page`.

### Task 7: Dev API fixture and e2e

**Files:**

- Modify: `scripts/localApi/plugin.js` (`GET /timeline` from the fixture mailbox, tasks and documents, honouring `from`/`to`/`types`/`person`/`project`); Test: `scripts/localApi` spec if one covers routes; Create: `e2e/timeline.spec.js`

- [ ] **Step 1: e2e** `the timeline shows today's activity, filters it and opens an item`: open `/timeline` from the sidebar, see Today with a received email and a task, toggle Mail off, open a task row → task panel.
- [ ] **Step 2: Run** `npx playwright test --project=chromium e2e/timeline.spec.js` — FAIL, then implement the fixture — PASS (Firefox too).
- [ ] **Step 3:** Full Web checks; commit `Serve the timeline from the dev API, and test it end to end`.

**Ship the Web:** PR after the Worker is deployed; merge after checks.

## Cookie-Docs (branch `timeline`)

### Task 8: Docs

- Modify: `docs/02-components/01-cookie-web.mdx` (a **Timeline** section: what's included, filters and their limits, the 30-day document thinning, "meeting" meaning), `docs/02-components/02-cookie-worker.mdx` (`GET /timeline` contract and the chat injection), `docs/04-ai-features.mdx` (assistant answers). Build with `npm run build`; PR; merge after checks.
