# Faster AI Sorting Retries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Retry AI sorting about 1 and 5 minutes after a message arrives when its first run did not finish, instead of waiting for the 15-minute cron.

**Architecture:** `mail-app-ingest` sends each stored message's id to the Cloudflare Queue `mail-ai-retry` with a 60-second delay, and consumes that queue itself. The consumer claims the `message_ai` row in Postgres and runs the existing enrichment. The inline run and the cron stay as they are.

**Tech Stack:** Cloudflare Workers and Queues, Postgres through Hyperdrive (`postgres` v3), Sentry, Vitest, Wrangler.

**Spec:** `docs/superpowers/specs/2026-12-25-ai-sorting-queue-design.md`

## Global Constraints

- The queue body is exactly `{ messageUuid }`. No email content, address or subject goes to the queue.
- A failed send never throws and never changes storing, forwarding or the inline run.
- Queue `mail-ai-retry`, binding `AI_RETRY_QUEUE`; send delay 60 seconds, retry delay 240 seconds.
- Consumer: `max_batch_size` 10, `max_batch_timeout` 1, `max_retries` 1, `max_concurrency` 1, no dead-letter queue.
- `MAX_ENRICHMENT_ATTEMPTS` is 5.
- No migration, secret or new package. Option B (all sorting through the queue) is out of scope.
- Commits by `allistera <allistera@gmail.com>`, with no agent attribution. Lint passes before every push.

## Review Focus

1. The same queue message delivered twice, or after the cron has sorted the mail: no second AI call. (Task 1)
2. The user moves the mail in or out of Spam before the retry: their verdict stands and AI is not called. (Task 1)
3. The message is permanently deleted before the retry: the queue message is finished, with no error. (Task 1)
4. One message in a batch fails: the others are still finished, not redelivered. (Task 1)
5. Forwarding fails after storage and the sender redelivers: the first delivery has already queued the check, and the duplicate does not queue another. (Task 2)

---

### Task 1: Queue producer and consumer module

**Files:**

- Create: `workers/mail-app-ingest/src/aiRetryQueue.js`
- Modify: `workers/mail-app-ingest/src/enrich.js:30-33` (limit and its comment)
- Test: `workers/mail-app-ingest/test/aiRetryQueue.test.js`, `workers/mail-app-ingest/test/aiRetryQueue.database.test.js`

**Interfaces:**

- Consumes: `createSql`, `endSql` (`shared/db.js`), `captureHandledException`, `redact` (`src/sentry.js`), `MAX_ENRICHMENT_ATTEMPTS`.
- Produces:
  - `queueAiRetry(env, messageUuid: string): Promise<void>`; never rejects.
  - `claimForRetry(sql, messageUuid: string): Promise<{state: 'claimed', record: {messageId, fromAddress, subject, bodyText}} | {state: 'finished'} | {state: 'busy'}>`
  - `handleAiRetryBatch(batch, env, enrich): Promise<void>`, where `enrich(env, record, messageUuid)` resolves to `'done' | 'deferred' | 'failed'`.

- [ ] **Step 1: Write the failing unit tests** in `aiRetryQueue.test.js`, mocking `postgres` and `@sentry/cloudflare` as `handler.test.js` does:
  - `sends only the message id, delayed a minute`: `send` called once with `({ messageUuid: 'm1' }, { delaySeconds: 60 })`.
  - `sends nothing without an OpenAI key`: `send` not called.
  - `a failed send is reported and does not reject`: resolves; logs `ai_retry_enqueue_failed`; one Sentry capture with operation `ai_retry_enqueue`.
  - A table test over one-message batches:

    | claim      | enrich     | expected                       |
    | ---------- | ---------- | ------------------------------ |
    | `finished` | not called | `ack()`                        |
    | `busy`     | not called | `retry({ delaySeconds: 240 })` |
    | `claimed`  | `done`     | `ack()`                        |
    | `claimed`  | `deferred` | `ack()`                        |
    | `claimed`  | `failed`   | `retry({ delaySeconds: 240 })` |

  - `a database error retries the message and is reported`: `retry({ delaySeconds: 240 })`; Sentry operation `ai_retry`; the connection string is not in the capture.
  - `one failure does not redeliver the rest`: in a batch of two, the first gets `retry` and the second `ack`; the handler resolves.
  - `a body without a message id is dropped`: `ack()`, no query.

- [ ] **Step 2: Write the failing database tests** in `aiRetryQueue.database.test.js`, with the `createMigratedDatabase` and fixtures setup from `ruleActions.database.test.js`. Each sets `message_ai` and calls `claimForRetry`:
  - `pending`, and separately `failed` with 4 attempts, `updated_at` 45 seconds ago: `claimed`, the record's four fields match the message, and `updated_at` is now under 5 seconds old.
  - The same row claimed again straight away: `busy`.
  - `pending`, `updated_at` 10 seconds ago: `busy`.
  - `completed`; `provider = 'user'` with `completed`; `failed` with 5 attempts; a deleted message; an unknown id: all `finished`.

- [ ] **Step 3: Run the unit tests and see them fail**

Run: `npx vitest run workers/mail-app-ingest/test/aiRetryQueue.test.js`
Expected: FAIL, cannot resolve `../src/aiRetryQueue.js`.

- [ ] **Step 4: Implement the module and set `MAX_ENRICHMENT_ATTEMPTS = 5`**
  - `claimForRetry` runs in one `sql.begin`: select the row by id joined to `messages`, `FOR UPDATE OF ai`; decide `finished` (no row, status not `pending`/`failed`, or attempts at the limit), then `busy` (`updated_at` within 30 seconds, compared in SQL), otherwise stamp `updated_at = now()`. The stamp also makes the cron skip the row for 2 minutes.
  - `handleAiRetryBatch` handles messages concurrently, each with its own client that is closed before `enrich` runs. It logs `ai_retry` with `outcome` and `attempt` per message.
  - The limit's comment says why it is 5: the inline run and two queue tries, leaving two for the cron.

- [ ] **Step 5: Run the unit tests and see them pass**

Run: `npx vitest run workers/mail-app-ingest/test/aiRetryQueue.test.js`
Expected: PASS. The database file is skipped without a test database; CI runs it.

- [ ] **Step 6: Commit** `Add the AI sorting retry queue module`

### Task 2: Connect it to the Worker

**Files:**

- Modify: `workers/mail-app-ingest/src/worker.js` (on-time and late-store paths, new `queue` handler, `runAiEnrichment`), `workers/mail-app-ingest/wrangler.jsonc`, `workers/mail-app-ingest/worker-configuration.d.ts` (generated)
- Test: `workers/mail-app-ingest/test/handler.test.js`

**Interfaces:**

- Consumes: `queueAiRetry` and `handleAiRetryBatch` from Task 1.
- Produces: `runAiEnrichment` resolves to `'done' | 'deferred' | 'failed'` and accepts the trigger `'queue'`; the default worker has `queue(batch, env, ctx)`.

- [ ] **Step 1: Write the failing tests.** Add `AI_RETRY_QUEUE: { send: vi.fn(async () => undefined) }` to the `env()` helper, then:
  - `queues a retry check for a stored message`: one send with that message's id.
  - `queues the check even when forwarding then fails`: `forward` rejects with a transient error; the handler rejects; one send.
  - `queues the check for a late store`: extend the existing late-store setup; one send.
  - `queues nothing for a duplicate`: no send.
  - `stores, forwards and sorts when the queue is down`: `send` rejects; the handler resolves, `forward` is called and OpenAI is called once.
  - `the queue sorts a message left pending`: `worker.queue` with one message calls OpenAI once, then `ack()`.
  - `a blocked region on the queue is retried and reported`: `retry({ delaySeconds: 240 })` and one Sentry capture.
  - `a spent AI budget on the queue is left to the cron`: `quotaAllowed: false`; `ack()`, no OpenAI call.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run workers/mail-app-ingest/test/handler.test.js`
Expected: the new tests FAIL (no send; `worker.queue` is not a function).

- [ ] **Step 3: Implement**
  - Call `ctx.waitUntil(queueAiRetry(env, messageUuid))` when the store outcome is `inserted`: on time, before the block that starts the inline run and before forwarding; late, before the search sync.
  - `queue` calls `configureOpenAi(env)`, then `handleAiRetryBatch` with an `enrich` that runs `runAiEnrichment` with trigger `'queue'`.
  - `runAiEnrichment` returns `failed` from its catch and when there is no key, `deferred` when `enrichMessage` reports it, otherwise `done`. A search-sync error after a successful classification keeps today's handling; the retry then finds the row completed and stops.
  - The blocked-region deferral applies only to the `email` and `email_late` triggers.
  - Add the `queues` block with the Global Constraints values, then run `npm run types -- mail-app-ingest`.

- [ ] **Step 4: Run the Worker's tests and local checks**

Run: `npx vitest run workers/mail-app-ingest test/repository && npm run lint && npm run format:check && npm run typecheck && npm run knip && npm run dry-run -- mail-app-ingest`
Expected: all pass; the dry run lists `AI_RETRY_QUEUE`.

- [ ] **Step 5: Commit** `Retry unfinished AI sorting through a queue`

### Task 3: Documentation, release and live check

**Files:**

- Modify: `README.md` (Worker table line 23; capabilities line 912, "batches of three" is 10; bindings table; line 1605 triggers; required permissions beside `CLOUDFLARE_API_TOKEN`), `RUNBOOK.md` (line 130, "up to three" is 10 and "three failures" is five; how to read `ai_retry` logs and the queue backlog)
- Modify in Cookie-Docs, as its own pull request: `docs/01-architecture.mdx:69`, `diagrams/inbound-mail.workflow.json` (add the queue; the "3 stale rows" tag is 10)

- [ ] **Step 1: Update both repositories' documentation**, run each one's lint and format checks, and commit.
- [ ] **Step 2: Push both branches and open pull requests.** Wait for CI, including the database tests. Ask the owner before merging.
- [ ] **Step 3: Create the queue** with `npx wrangler queues create mail-ai-retry`. Check with `npx wrangler queues list`.
- [ ] **Step 4: After the merge, deploy** with `gh workflow run deploy.yml -R allistera/Cookie-Worker --ref main -f worker=mail-app-ingest`. If the token is refused, ask the owner to add Queues edit permission, then rerun. Check that the queue shows `mail-app-ingest` as both producer and consumer.
- [ ] **Step 5: Check live.** For the next real emails: each is sorted as quickly as before, `ai_retry` logs `finished` about a minute later, the backlog returns to 0, and Sentry has no new errors.
- [ ] **Step 6: Report what is not yet proven.** Failures are rare (about 40 a month), so a real queue retry, and a region refusal clearing on it, may take days to appear. Give the query that measures messages over 5 minutes, and do not claim either before it is seen.
