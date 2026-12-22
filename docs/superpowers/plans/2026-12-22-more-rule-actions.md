# More Rule Actions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A rule can do several things at once: add tags, mark done, star,
set category, snooze, set expiry, create a task or send a push.

**Architecture:** A new `label_rule_actions` table holds a rule's actions.
mail-app-ingest loads every matching rule's actions and merges them into one
plan with a pure function. It then runs that plan inside the existing
transaction: conditions rules at storage time (rules.js), AI rules after
classification (enrich.js). Task creation is held in a follow-up row until
the spam verdict is known. Push works through a `force_notify` flag on the
notification event rows, and the two notification queries honour that flag.

**Tech Stack:** Cloudflare Workers (JS + JSDoc types), postgres.js, Postgres
migrations (`migrations/migrate.sh`), vitest (unit + `npm run test:db`
database tests), Vue 3 + Pinia (Cookie-Web), Playwright e2e with the local
stand-in API (`Cookie-Web/scripts/localApi/plugin.js`).

**Spec:** `Cookie-Worker/docs/superpowers/specs/2026-12-22-more-rule-actions-design.md`

## Global Constraints

- Action types, exactly: `apply_label`, `mark_done`, `star`, `set_category`, `snooze`, `set_expiry`, `create_task`, `send_push`.
- 1–10 actions per rule. Several `apply_label` actions are allowed, but each must use a different label. At most one each of `set_category`, `snooze`, `set_expiry`, `create_task`. At most one `mark_done`, `star` and `send_push`.
- Forbidden pairs in one rule: mark_done+snooze, mark_done+send_push, snooze+send_push, star+set_expiry, snooze+set_expiry.
- Snooze days: an integer from 1 to 30. Wake time: `((arrived_at AT TIME ZONE tz)::date + days + time '08:00') AT TIME ZONE tz`.
- Expiry types: `code`, `promotion`, `other`. Task due values: `today` or `none`. "Today" is `(arrived_at AT TIME ZONE tz)::date`.
- `label_rules.time_zone` is an IANA name, validated with `Intl.DateTimeFormat` (reuse the pattern in `shared/calendarInvitation.js` `validInvitationTimeZone`). Backfilled rows get `'UTC'`.
- Rules act only on mail with `screening_status = 'allowed'` whose sender is not blocked (`effective_sender_decision(...) <> 'blocked'`).
- Task content is the subject, or `(no subject)` when there is none. Description: `From: <from_name> <from_address>`. (Plan call: Cookie-Web has no per-email URL, so the spec's "link to the email" is dropped. Flag this to the owner.)
- Push never gets through spam, blocked senders, or archived, deleted or snoozed mail. It does get through muted threads and categories with notifications off.
- A Paper Trail message never expires, even when a rule sets an expiry.
- Migrations: bare column-0 `BEGIN;`/`COMMIT;`, append-only, expand first. The legacy `label_rules.action`/`label_id` stay, mirrored on every write: `action = 'mark_done'` if the rule has a mark_done action, else `'apply_label'`; `label_id` = the first apply_label's label, or NULL.
- Every new table: `ENABLE ROW LEVEL SECURITY` + `REVOKE ALL PRIVILEGES ... FROM anon, authenticated`.
- Before every push, Worker runs `npm run format:check && npm run lint && npm run typecheck && npm run knip && npm test && npm run test:db`. Cookie-Web runs format, lint, knip, the full `test:coverage` and `build`.

## Review Focus

1. **A rule created by the old API during the deploy window has no action rows.** It must still act: the loader falls back to the legacy columns when a rule has zero action rows (Task 3 test `legacy rule without action rows still applies`).
2. **A label or category is deleted after the rule was saved.** Only that action goes, and the rest of the rule keeps working. A rule left with zero actions does nothing (Task 1 test `deleting a label removes its action but keeps the rule`; Task 3 test `rule whose only action was cascaded away does nothing`).
3. **An invalid or obsolete stored time zone** (for example, renamed in tzdata) must not roll back ingest. Snooze and task fall back to UTC (Task 3 test `bad time zone falls back to UTC`).
4. **Empty subject, very long subject.** The task content is `(no subject)` for an empty or whitespace-only subject, and is truncated to 500 characters (plan call: `task_items.content` has no length check, and this keeps it in line with what the task UI accepts) (Task 4 test `task content for empty and long subjects`).
5. **The same message is re-delivered or enrichment retries.** Tasks must not be created twice, and pushes must not double-fire. The follow-up row is unique per (message, rule action) and is deleted when released, and event inserts are `ON CONFLICT` (Task 4 test `retried enrichment creates one task`).

---

## File map

Cookie-Worker:

- `migrations/0145_rule_actions.sql`: the schema (Task 1)
- `migrations/__tests__/rule-actions.test.js`: migration tests (Task 1)
- `shared/ruleActions.js`: action validation and the plan merge, both pure (Task 2)
- `workers/mail-app-ingest/src/ruleActions.js`: loading and applying actions, plus the held-task release (Tasks 3–5)
- `workers/mail-app-ingest/src/rules.js`, `enrich.js`, `worker.js`, `emailExpirySweep.js` (Tasks 3–6)
- `workers/cookie-web-notifications/src/notificationEvents.js`, `ntfy.js` (Task 7)
- `workers/cookie-web-labels/src/labelRules.js`, `rulePreview.js`, `shared/rulePreview.js`, `workers/cookie-web-ai/src/rulePreview.js`, `ruleDraft.js` (Tasks 8–9)

Cookie-Web:

- `scripts/localApi/plugin.js`, `src/stores/mailSettingsActions.js` (Task 10)
- `src/components/RuleActionList.vue` (new), `src/views/SettingsView.vue`, `src/components/RuleSimulator.vue`, `e2e/rules.spec.js` (Tasks 11–12)

---

### Task 1: Migration 0145_rule_actions

**Files:**

- Create: `Cookie-Worker/migrations/0145_rule_actions.sql`
- Test: `Cookie-Worker/migrations/__tests__/rule-actions.test.js` (follow `email-expiry.test.js`: `createDatabaseBefore` for the backfill, `createMigratedDatabase` for the rest)

**Interfaces — Produces:**

- `label_rule_actions(id uuid PK, rule_id uuid NOT NULL → label_rules ON DELETE CASCADE, type text NOT NULL CHECK (type IN <the 8 types>), label_id uuid → labels ON DELETE CASCADE, category_id uuid → email_categories ON DELETE CASCADE, days int CHECK (days BETWEEN 1 AND 30), expiry_type text CHECK (IN code/promotion/other), task_due text CHECK (IN today/none), position int NOT NULL DEFAULT 0)`. It has one CHECK `label_rule_actions_params_ck` so that each type has exactly its own parameter set: apply_label→label_id; set_category→category_id; snooze→days; set_expiry→expiry_type; create_task→task_due; the rest→all NULL. It also has a partial unique index on (rule_id, type) for the types that may appear once, a unique index on (rule_id, label_id) where label_id is not null, and an index on (rule_id, position).
- `label_rules.time_zone text NOT NULL DEFAULT 'UTC' CHECK (length(time_zone) BETWEEN 1 AND 100)`
- `messages.rule_expiry_type text CHECK (IN code/promotion/other)`
- `browser_notification_events.force_notify boolean NOT NULL DEFAULT false`, the same on `ntfy_notification_events`
- `rule_task_followups(id uuid PK, user_id → users CASCADE, message_id → messages CASCADE, action_id → label_rule_actions CASCADE, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (message_id, action_id))`, with an index on created_at
- `DROP CONSTRAINT label_rules_action_label_ck` (an apply_label mirror may now have a NULL label_id)
- Re-create the `label_rules.label_id` FK as `ON DELETE SET NULL` (0029 made it CASCADE, which would delete a whole multi-action rule when its first tag's label is deleted). Look up the existing constraint name with `\d label_rules` in a migrated test DB.
- Backfill: one action row (position 0) per existing rule, taken from `action`/`label_id`
- `message_expiry_due_batch`: `CREATE OR REPLACE` it with the same body, except that the type becomes `COALESCE(m.rule_expiry_type, ai.expiry_type)` in both the WHERE and the `pref` lookup. The Paper Trail exclusion stays. Recreate the REVOKE/GRANT lines exactly as in 0138.

- [ ] **Step 1: Write failing tests**
  - `backfills one action per existing rule`: before 0145, insert an apply_label rule and a mark_done rule. After it, each has exactly one action row of the matching type, and the apply_label row carries the label_id.
  - `params check rejects mismatched parameters`: inserting `{type:'star', label_id:X}` throws a check violation, and so does `{type:'snooze', days:31}`.
  - `one star per rule`: a second star row on the same rule throws a unique violation.
  - `deleting a label removes its action but keeps the rule`: a tag+star rule survives with only its star action, and the legacy `label_id` becomes NULL.
  - `rule expiry type makes mail expire and survives a classifier type`: set prefs.emailExpiry.promotion enabled for 1 day, an old message with `message_ai.expiry_type NULL` and `rule_expiry_type 'promotion'`. `message_expiry_due(id)` is not null.
  - `Paper Trail still protects rule-expired mail`: the same setup plus the Paper Trail system label gives NULL.
- [ ] **Step 2:** `npm run test:db -- migrations/__tests__/rule-actions.test.js`. Expected: FAIL (the migration is missing).
- [ ] **Step 3:** Write the migration, with a header comment in the house style: why, what reads it, and that it must be applied before deploying mail-app-ingest, cookie-web-labels and cookie-web-notifications.
- [ ] **Step 4:** Re-run. Expected: PASS. Also run `npx vitest run migrations/__tests__/numbering.test.js migrations/__tests__/migration-chain.test.js`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(db): rule actions table, rule expiry type, forced notifications`.

### Task 2: Pure action validation and plan merge

**Files:**

- Create: `Cookie-Worker/shared/ruleActions.js`
- Test: `Cookie-Worker/shared/__tests__/ruleActions.test.js` (or the repo's existing location for shared tests, `test/` if `shared/__tests__` does not exist)

**Interfaces — Produces:**

- `export const RULE_ACTION_TYPES` (the 8 strings, in order)
- `export function normalizeRuleActions(input: unknown): RuleAction[] | null`, where `RuleAction = {type, label_id?, category_id?, days?, expiry_type?, task_due?}`. It keeps only the keys that type uses, enforces every Global Constraints rule, and returns null on any violation. Ids are checked with `validId`.
- `export function legacyRuleColumns(actions: RuleAction[]): {action: 'apply_label'|'mark_done', label_id: string|null}`
- `export function actionsFromLegacy(action: string|null, labelId: string|null): RuleAction[]`. It returns `[]` when apply_label has no label.
- `export function mergeRulePlans(rules: {id: string, actions: (RuleAction & {id: string})[]}[]): RulePlan`, where `RulePlan = {labels: {labelId, ruleId}[], done: boolean, star: boolean, categoryId: string|null, snoozeDays: number|null, expiryType: string|null, tasks: {actionId, ruleId, due}[], push: boolean, snoozeRuleId: string|null}`. Rules are applied in the given order and later scalars win. If `done` is set, then `snoozeDays = null` and `push = false`.

- [ ] **Step 1: Write failing tests**, one per rule:
  - `accepts tag+star+push`
  - `rejects each forbidden pair`, with five cases from Global Constraints
  - `rejects a duplicate label` and `rejects two categories`
  - `rejects 11 actions` and `rejects []`
  - `rejects snooze days 0 and 31 and 2.5`
  - `strips unrelated keys`: `{type:'star', label_id:'x'}` normalises to `{type:'star'}`. Plan call: unrelated keys are stripped, not rejected, so older clients can't break.
  - `legacy mirror prefers mark_done and the first tag`
  - `merge: later category wins`, `merge: done in any rule drops snooze and push`, `merge: tasks from two rules both kept`
- [ ] **Step 2:** `npx vitest run shared/__tests__/ruleActions.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(rules): validate and merge rule actions`.

### Task 3: Load actions and apply them at storage time (conditions rules)

**Files:**

- Create: `Cookie-Worker/workers/mail-app-ingest/src/ruleActions.js`
- Modify: `Cookie-Worker/workers/mail-app-ingest/src/rules.js` (`applyLabelRules`)
- Test: `Cookie-Worker/workers/mail-app-ingest/test/ruleActions.database.test.js` (pattern: `workers/cookie-web-labels/test/rulePreview.database.test.js`); update `test/rules.test.js` mocks as needed

**Interfaces:**

- Consumes: `mergeRulePlans`, `actionsFromLegacy` (Task 2)
- Produces:
  - `export async function loadRuleActions(tx, ruleIds: string[]): Promise<Map<ruleId, {timeZone, actions}>>`. A rule with zero action rows falls back to `actionsFromLegacy(action, label_id)`. A rule whose actions were all cascaded away has legacy columns that cannot act: its label FK is now SET NULL (Task 1), so `apply_label`/NULL yields `[]`. The exception is a rule mirrored as `mark_done`, which keeps its mark_done action row because nothing cascades it. So the fallback never resurrects a deleted action.
  - `export async function applyRulePlan(tx, ctx: {userId, messageUuid, timeZone, phase: 'store'|'enrich'}, plan: RulePlan): Promise<void>`. It applies the plan exactly as the spec's action table says. Labels are inserted with `source = ctx.phase === 'store' ? 'rule' : 'ai'`. Snooze and task dates use the SQL in Global Constraints, with `arrived_at = COALESCE(m.released_at, m.created_at)`. Push upserts `browser_notification_events` (and `ntfy_notification_events` when the user has an enabled subscription) `ON CONFLICT (message_id) DO UPDATE SET force_notify = true`. After a push insert, call `realtime.send(jsonb_build_object('op','INSERT','event_id', <event_id>), 'inbox-changed', 'inbox:' || user_id, true)` inside `BEGIN … EXCEPTION WHEN OTHERS THEN NULL`, the way the trigger in 0105 does. In the store phase, tasks become `rule_task_followups` rows (`ON CONFLICT DO NOTHING`).
  - The whole of `applyRulePlan` is skipped unless the message is `screening_status = 'allowed'` and its sender is not blocked. Add tag and mark done keep today's behaviour, so the gate applies to the new actions only.
- `applyLabelRules` keeps its signature and return value (the number of matched rules), and builds one plan from all matched rules in `ORDER BY r.created_at`. The current code orders by `r.id`: change it.

- [ ] **Step 1: Write failing DB tests**
  - `tag + star + category + snooze in one rule`: after `applyLabelRules`, the label row has source `'rule'`, `is_starred`, `category_id`, and `scheduled_for` = 08:00 Europe/London on arrival+3 for a rule with `time_zone 'Europe/London'`, days 3. Use an arrival at 23:30 UTC on a winter date to prove the local-date maths.
  - `create_task is held, not created`: one `rule_task_followups` row, zero `task_items`.
  - `send_push on a muted thread inserts a forced event`
  - `mark_done in one rule cancels another rule's snooze`
  - `blocked sender gets tags but no star`
  - `legacy rule without action rows still applies`
  - `rule whose only action was cascaded away does nothing`: delete the category behind a set_category-only rule.
  - `bad time zone falls back to UTC`: update `time_zone` to `'Mars/Olympus'` directly in SQL. Snooze still lands at 08:00 UTC and nothing throws.
- [ ] **Step 2:** `npm run test:db -- workers/mail-app-ingest/test/ruleActions.database.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement. For the time zone fallback, validate in JS with `Intl.DateTimeFormat` before passing it to SQL.
- [ ] **Step 4:** Re-run, plus `npx vitest run workers/mail-app-ingest`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(ingest): apply every action of matching conditions rules`.

### Task 4: AI rules apply actions; held tasks released after classification

**Files:**

- Modify: `Cookie-Worker/workers/mail-app-ingest/src/enrich.js` (the AI-rules query around line 146, the apply loop around lines 293–311, and the category fill at line 288)
- Modify: `Cookie-Worker/workers/mail-app-ingest/src/ruleActions.js`
- Test: `Cookie-Worker/workers/mail-app-ingest/test/ruleActions.database.test.js`, `test/enrich.test.js`

**Interfaces — Produces:**

- `export async function releaseHeldTasks(tx, messageUuid: string, verdict: 'spam'|'inbox'|string): Promise<number>`. It creates `task_items` for the message's follow-ups unless the verdict is `'spam'`, then deletes the follow-ups. Content and description follow Global Constraints. `due_date` is today in that rule's time zone when `task_due = 'today'`.
- In enrich's success transaction:
  1. Merge the matched AI rules with `mergeRulePlans`.
  2. If the plan has a categoryId, it **replaces** `selectedCategoryId`. The existing `category_id IS NULL` guard stays.
  3. If the message is already archived (`is_archived` read under the existing row lock), drop the plan's snooze and push.
  4. If `plan.done`, also set `scheduled_for = NULL` and `UPDATE` both event tables `SET force_notify = false` for the message.
  5. Run `applyRulePlan(tx, {phase:'enrich', ...}, plan)`. AI-rule tasks are created directly (phase enrich), not held.
  6. Run `releaseHeldTasks(tx, messageUuid, verdict)`.
- The early-return path where the user already reported spam (provider `'user'`) also calls `releaseHeldTasks` with the user's verdict.

- [ ] **Step 1: Write failing tests**
  - `held task is created when not spam`
  - `held task is dropped when spam`
  - `AI rule category replaces the classifier pick`
  - `hand-picked category beats an AI rule`: set `category_id` before enrich runs.
  - `AI mark_done clears a conditions-rule snooze and forced push`
  - `AI rule on already-done mail skips snooze and push`
  - `task content for empty and long subjects`
  - `retried enrichment creates one task`: call the release twice.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the DB test file and `npx vitest run workers/mail-app-ingest`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(ingest): AI rules run every action; release held tasks after classification`.

### Task 5: Sweep stale held tasks

**Files:**

- Modify: `Cookie-Worker/workers/mail-app-ingest/src/ruleActions.js`, `src/worker.js` (the scheduled handler, next to the recovery sweep)
- Test: the DB test file plus `test/worker.test.js` (or wherever the scheduled handler is tested)

**Interfaces — Produces:** `export async function releaseStaleHeldTasks(sql, olderThanMinutes = 30): Promise<number>`. It selects follow-ups older than that `FOR UPDATE SKIP LOCKED`, limited to 100, joined to `message_ai`. Each is released with verdict `COALESCE(ai.spam_verdict, 'inbox')`. This covers a quota-deferred or permanently failed enrichment (spec: "run as not-spam").

- [ ] **Step 1: Write failing tests**: `stale follow-up released as not-spam`, `fresh follow-up left alone`, `stale follow-up on spam dropped`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and wire into the cron. The sweep logs `{event:'rule_tasks_released', count}` when count > 0.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(ingest): release held rule tasks the classifier never reached`.

### Task 6: Email Expiry sweep reads the rule-set type

**Files:** Modify `Cookie-Worker/workers/mail-app-ingest/src/emailExpirySweep.js` (lines ~70–76). Test: its existing test file.

- [ ] **Step 1: Write failing test** `sweep picks up rule-expired mail`: a message with `rule_expiry_type 'code'`, no AI type, code expiry enabled, and an armed time over a day old. The sweep deletes it.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Change the candidate filter to `COALESCE(m.rule_expiry_type, ai.expiry_type) IS NOT NULL`, and the prefs lookup to that same expression. If the sweep already only calls `message_expiry_due_batch`, only its pre-filter changes.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(expiry): sweep honours rule-set expiry`.

### Task 7: Notifications honour force_notify

**Files:** Modify `Cookie-Worker/workers/cookie-web-notifications/src/notificationEvents.js` (`claimNotificationEvent`) and `src/ntfy.js` (`deliverPendingNtfy`). Tests: their existing test files (DB tests if present, else add `test/forceNotify.database.test.js`).

- [ ] **Step 1: Write failing tests**
  - `forced event claims in a muted thread`
  - `forced event claims in a category with notifications off`
  - `forced event still refused for spam / blocked / archived / snoozed`, as four cases
  - The same set for ntfy delivery.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** In both queries, wrap only the muted-thread and category checks as `(event.force_notify OR (<existing check>))`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(notifications): rule pushes get through mute and quiet categories`.

### Task 8: Labels API speaks actions

**Files:** Modify `Cookie-Worker/workers/cookie-web-labels/src/labelRules.js`. Test: `workers/cookie-web-labels/test/labelRules.test.js` plus a DB test if one exists for rules CRUD.

**Interfaces:**

- Consumes: `normalizeRuleActions`, `legacyRuleColumns`, `actionsFromLegacy` (Task 2)
- Produces (the API contract Cookie-Web uses):
  - GET `/labels/rules` → each rule gains `actions: RuleAction[]` (ordered by position) and `time_zone`. `action` and `label_id` stay for old tabs.
  - POST/PATCH accept `actions` and `time_zone`. A body with `action`/`label_id` and no `actions` is translated by `actionsFromLegacy`. A PATCH with neither key keeps the stored actions. If `actions` is present, it replaces all of them (delete + insert under `lockRules`).
  - Every `label_id` must be a user label (`kind = 'user'`) and every `category_id` one of the user's categories, otherwise 400 `{error:'Unknown label or category'}`. A bad combination gives 400 `{error:'Those actions cannot be combined'}`. A bad time zone gives 400.
  - The legacy columns are written with `legacyRuleColumns`.
  - The response rule has the same shape as GET.

- [ ] **Step 1: Write failing tests**: `create with tag+star+push returns actions`, `legacy body creates one action`, `patch replaces actions`, `patch without actions keeps them`, `rejects another user's category`, `rejects forbidden pair`, `rejects bad time zone`, `list includes actions and time_zone`.
- [ ] **Step 2:** Run `npx vitest run workers/cookie-web-labels`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run, plus `npm run contracts` if the API schema needs regenerating (`contracts/api.schema.json`). Expected: PASS, contracts clean.
- [ ] **Step 5:** Commit: `feat(labels): rules carry a list of actions`.

### Task 9: Preview and AI drafting understand actions

**Files:** Modify `Cookie-Worker/shared/rulePreview.js` (`previewOptions`, `previewPage`), `workers/cookie-web-labels/src/rulePreview.js`, `workers/cookie-web-ai/src/rulePreview.js`, `workers/cookie-web-ai/src/ruleDraft.js`. Tests: `rulePreview.database.test.js`, `ruleDraft.test.js`.

**Interfaces — Produces:**

- `previewOptions(body)` accepts `actions` (via `normalizeRuleActions`) or the legacy pair, and returns `{actions, after}`.
- `previewPage` sets `applied` to true when every state-type action already holds: the tag is present, done (archived and read), starred, the category matches. Snooze, expiry, task and push don't count towards `applied`. If a rule has only those, `applied` is false.
- Each preview row gains `paper_trail: boolean` when the actions include set_expiry, so the simulator can show "won't expire: Paper Trail".
- The drafter's schema replaces `action`/`label_id` with `actions` (items: `type` enum + nullable `label_id`, `category_id`, `days`, `expiry_type`, `task_due`, all required for strict mode). `validateDraft` uses `normalizeRuleActions` plus the existing label/category ownership checks. The categories list is passed into the prompt alongside labels.

- [ ] **Step 1: Write failing tests**: `preview counts star+tag as applied only when both hold`, `preview of push-only rule affects every match`, `preview flags Paper Trail for expiry rules`, `draft returns actions`, `draft with forbidden pair is rejected`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run, then the full Worker pre-push checklist (Global Constraints). Expected: all pass.
- [ ] **Step 5:** Commit: `feat(rules): preview and AI drafts use actions`.

### Task 10: Cookie-Web data layer

**Files:** Modify `Cookie-Web/scripts/localApi/plugin.js` (the rules handler near line 3680), `src/stores/mailSettingsActions.js` (`createRule`/`updateRule`/`previewRule`). Tests: `src/stores/__tests__/inbox.spec.js`.

**Interfaces — Produces:** the store sends `actions` plus `time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone` on create and update. The stand-in API stores and returns `actions`, mirrors the legacy fields, and translates legacy bodies, matching Task 8's contract.

- [ ] **Step 1: Write failing tests**: `createRule sends actions and time_zone`, `updateRule sends actions`.
- [ ] **Step 2:** `npx vitest run src/stores/__tests__/inbox.spec.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(rules): store and stand-in API carry rule actions`.

### Task 11: Settings → Rules action list

**Files:**

- Create: `Cookie-Web/src/components/RuleActionList.vue`. Props: `modelValue: RuleAction[]`, `labels`, `categories`. Emits `update:modelValue`.
- Modify: `src/views/SettingsView.vue`. Replace the "Then" select (around lines 1597–1616) with `<RuleActionList v-model="ruleDraft.actions">`. `blankRuleDraft()` starts with `actions: [{type:'apply_label', label_id:''}]`. `editRule` copies `rule.actions`. `ruleInput` sends `actions`. The rules list item (around lines 1373–1389) shows a summary joined with " · ".
- Modify: `src/components/RuleSimulator.vue`. List each action under each match, and show "won't expire: Paper Trail" on flagged rows.
- Test: `src/components/__tests__/RuleActionList.spec.js`, `src/views/__tests__/SettingsView.spec.js`, `e2e/rules.spec.js`

Copy is exact. Add-menu labels: "Add tag", "Mark done", "Star", "Set category", "Snooze", "Set expiry", "Create task", "Send push". Summaries: "Tag <name>", "Done", "Star", "Category <name>", "Snooze <n>d", "Expire as <type>", "Task", "Push". Snooze control: "for [n] days, until 8am". Expiry hint, when that type is off in Settings: "<Type> expiry is off in Settings → Email expiry, so this won't delete anything." Hidden-option hint: "Some actions can't be combined with ones already added."

- [ ] **Step 1: Write failing tests**
  - `add menu hides actions that cannot combine`: after adding Mark done, Snooze and Send push are not offered.
  - `second category not offered`, `remove action`, `snooze days clamp to 1–30`
  - `rules list shows "Tag Receipts · Star · Push"`
  - `editing a legacy rule shows its single action`
  - Playwright `create a rule with tag, star and push, and see the summary`
- [ ] **Step 2:** Run the component and view specs. Expected: FAIL.
- [ ] **Step 3:** Implement within the existing Settings styles (`settings-row`, `settings-select`).
- [ ] **Step 4:** Run the specs, plus the targeted e2e `npx playwright test e2e/rules.spec.js` (local e2e is slow, so run only this spec). Then run the full Cookie-Web pre-push checklist, and measure the bundle the Vercel way (`cookie-web-bundle-budget-vercel-measure` memory) because SettingsView grows. Expected: all pass.
- [ ] **Step 5:** Commit: `feat(rules): Settings builds rules with several actions`.

### Task 12: Ship

- [ ] Cookie-Worker: open a PR from `feat/more-rule-actions` (it includes the spec and this plan). Wait for checks, answer feedback, merge with admin bypass via `gh`. The Migrate workflow applies 0145. Confirm with `./migrations/pending.sh`, which should be empty.
- [ ] Deploy Workers one at a time with the Deploy workflow (`workflow_dispatch`), in this order: migration, cookie-web-labels, mail-app-ingest, cookie-web-notifications, cookie-web-ai. cookie-web-labels goes first because the old labels PATCH writes only the legacy `action`/`label_id` columns, which the new ingest no longer reads once a rule has action rows: an edit saved through the old labels Worker after the new ingest is live would not take effect. After mail-app-ingest, check real traffic before the next: an inbound message stored, legacy rules still tagging (Cloudflare observability, no `ingest` errors).
- [ ] Cookie-Web: PR, checks, merge. **Before deploying**, check whether the 20 Dec web-deploy freeze (stale tabs during Vercel deploys) is still in force, and ask the owner if it is unclear.
- [ ] Signed-in check: create a tag+star+push rule, send a matching test mail, and confirm the tag, star and push.
