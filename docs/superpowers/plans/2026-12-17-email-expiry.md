# Email Expiry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete verification codes, promotions and other short-lived mail on the owner's schedule, with a notice on the email first.

**Architecture:** The ingest classifier stores a type on `message_ai`. One SQL function, `message_expires_at(uuid)`, derives the delete date from the type, `users.prefs.emailExpiry` and the exemptions. The reader and the cron sweep both call it.

**Tech Stack:** Cloudflare Workers, postgres.js 3, PostgreSQL 17, Vue 3, Pinia, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-17-email-expiry-design.md`

## Global Constraints

- Types: `code` (1 day), `promotion` (14), `other` (7). All off by default. Days 1 to 365.
- A type needs confidence of at least 0.9. Paper Trail mail gets no type.
- Only mail arriving at or after the type's `enabledAt` can expire.
- Soft delete only, 500 per tick, clearing `search_indexed_at`.
- Migration first, then Workers, then web. Web must work when the new fields are absent.

## Review Focus

- A star, Keep or reply commits just as the sweep runs: the email stays (Task 1).
- Malformed `emailExpiry` preferences: nothing expires and the sweep does not fail (Task 1).
- Changing one type must not restart another type's clock (Task 3).
- The delete time passes while the email is open: it reads "Will be deleted today" (Task 5).
- Keep fails: the notice stays and can be retried (Task 5).

---

### Task 1: Delete date and sweep

**Files:** Create `migrations/0132_email_expiry.sql`, `migrations/__tests__/email-expiry.test.js`, `workers/mail-app-ingest/src/emailExpirySweep.js`, `workers/mail-app-ingest/test/emailExpirySweep.test.js`. Modify `workers/mail-app-ingest/src/worker.js`, `.github/workflows/ci.yml` (Postgres 17 on 5439, database `cookie_email_expiry_test`, `EMAIL_EXPIRY_TEST_DATABASE_URL`).

**Interfaces produced:**

- `message_ai.expiry_type text` (`code|promotion|other` or NULL); `messages.is_kept boolean NOT NULL DEFAULT false`.
- `public.message_expires_at(p_message_id uuid) RETURNS timestamptz`, NULL when it never expires.
- `users.prefs.emailExpiry[type] = { enabled: boolean, days: number, enabledAt: epochSeconds, daysChangedAt: epochSeconds }`.
- `purgeExpiredMail(env, { createSql })`, logging `expired_mail_purged` / `expired_mail_purge_failed`.

- [ ] Write database tests: each date rule, each exemption, malformed preferences, the 500 limit, and a star and a reply that commit while the sweep is between its two statements.
- [ ] Run them against a disposable Postgres; expect failure.
- [ ] Write the migration and sweep. In one transaction, the sweep picks candidates with `FOR UPDATE OF m SKIP LOCKED`, then a second statement rechecks `message_expires_at(id) <= now()` on a fresh snapshot and updates.
- [ ] Add unit tests for logging, retry and swallowed errors; wire into the 15-minute cron; run; commit.

### Task 2: Classification

**Files:** Modify `workers/mail-app-ingest/src/enrich.js`, `workers/mail-app-ingest/test/enrich.test.js`.

**Interfaces produced:** `classifyEmail` result gains `expiry_type: 'code'|'promotion'|'other'|null`; `PROMPT_VERSION = 'email-enrichment-v8'`; `EXPIRY_THRESHOLD = 0.9`.

- [ ] Test: model output `expiry: { type, confidence }` is stored at 0.9; NULL at 0.89, for `none`, missing, unknown, spam and Paper Trail.
- [ ] Run, implement, run, commit.

### Task 3: Settings API

**Files:** Create `workers/cookie-web-emails/src/emailExpiry.js`, `workers/cookie-web-emails/test/emailExpiry.test.js`. Modify its `src/worker.js`, `test/worker.test.js`.

**Interfaces produced:** `GET`/`PUT /emails/expiry` answering `{ expiry: { code, promotion, other }, minDays: 1, maxDays: 365 }`, each type `{ enabled, days }`. PUT takes `{ expiry }` with all three types; 400 otherwise.

- [ ] Test: defaults; validation; switching on stamps `enabledAt`; changing days stamps `daysChangedAt`; unchanged types keep both stamps; off then on restamps.
- [ ] Run, implement as a transaction holding the `users` row, run, commit.

### Task 4: Reader API

**Files:** Modify `workers/cookie-web-messages/src/messages.js` and its tests; extend the Task 1 database test; add the new columns and function to `migrations/__tests__/thread-read.test.js`'s fixture.

**Interfaces produced:** `GET /messages?id=` gains `expiry_type` and `expires_at` (ISO or null). `PATCH /messages` accepts `{ id, is_kept: boolean }`.

- [ ] Test the response fields, Keep clearing `expires_at`, another owner getting 404, and a non-boolean getting 400.
- [ ] Run, implement, run, commit. Then run every CI check for the repo.

### Task 5: Web app (Cookie-Web)

**Files:** Create `src/components/EmailExpirySettings.vue`, `src/components/ExpiryNotice.vue`, `src/lib/emailExpiry.js` and specs. Modify `src/lib/settingsSections.js`, `src/views/SettingsView.vue`, `src/views/TraditionalInboxView.vue`, `src/components/ThreadMessage.vue`, `src/stores/mailReader.js`, `src/stores/inbox.js`, `scripts/localApi/plugin.js`, `e2e/vue.spec.js`.

**Interfaces:** `expiryLabel(expiresAt, now): string` gives "Will be deleted today" within 24 hours, otherwise "Will be deleted in N days", rounded up. `store.keepMessage(id): Promise<boolean>`. `<ExpiryNotice :message-id>` reads the cached body.

- [ ] Test wording boundaries, notice absent without a date, Keep, failed Keep, settings load, load failure, validation and save.
- [ ] Run, implement, run; add an end-to-end test; take a screenshot; commit.
- [ ] After a star, snooze or reply, refresh the notice so it never shows a stale date.

### Task 6: Docs (Cookie-Docs)

- [ ] Document settings, rules, API, sweep log events and migration `0132`; remove the idea from `ideas.md`; run the docs checks; commit.

### Task 7: Review and merge

- [ ] Fresh reviewer over all three branches; fix real findings.
- [ ] Open PRs, wait for checks, address feedback, merge Worker, then Web, then Docs.
