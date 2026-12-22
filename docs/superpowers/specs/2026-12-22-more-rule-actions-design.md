# More Rule Actions — design

Approved by the owner on 2026-12-22. Spans Cookie-Worker (schema, ingest,
labels API, AI rule drafting, rule preview) and Cookie-Web (Settings → Rules,
rule simulator).

## Intent

A rule can only add a tag or mark mail done today. The owner wants a rule to
also star mail, set its category, snooze it, set an expiry, create a task or
send a push, so one rule handles what would otherwise be manual triage.

## Goals

- One rule carries **several actions** ("+ Add action"), replacing the single
  "Then" choice. Existing rules keep working unchanged.
- New actions: **star**, **set category**, **snooze**, **set expiry**,
  **create task**, **send push**, alongside **add tag** and **mark done**.
- Works for both rule kinds: conditions rules (applied in the storage
  transaction, `mail-app-ingest/src/rules.js`) and AI rules (applied after
  classification, `mail-app-ingest/src/enrich.js`).
- The rule simulator / preview shows every action a rule would take.
- The AI rule drafter (`cookie-web-ai/src/ruleDraft.js`) can propose the new
  actions.

## Non-goals

- Applying rules to mail already in the inbox (rules stay inbound-only, as
  today).
- A "only rule-matched mail notifies me" mode. Push is an action, not a new
  notification setting.
- Linking tasks to emails in the task UI (no `message_id` on `task_items`).

## Anti-goals

- A rule silently doing nothing because another part of the system
  overwrites it (e.g. the classifier replacing a rule-set expiry).
- A rule action breaking ingest: every action runs inside the existing
  transaction, and a bad action must never roll back the message.
- Push getting through spam or blocked senders.

## Actions and their exact behaviour

| Action       | Parameters                     | Effect on matching mail                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Add tag      | label                          | Unchanged: `message_labels` row, `source = 'rule'` (conditions) or `'ai'` (AI).                                                                                                                                                                                          |
| Mark done    | —                              | Unchanged: `is_archived = true, is_unread = false`.                                                                                                                                                                                                                      |
| Star         | —                              | `messages.is_starred = true`.                                                                                                                                                                                                                                            |
| Set category | category                       | `messages.category_id = <category>`. The classifier only fills an empty category (enrich.js), so a conditions rule wins over it. An AI rule's category replaces the classifier's pick in the same transaction, but never a category the owner chose by hand (see below). |
| Snooze       | days, 1–30                     | `messages.scheduled_for` = 08:00 in the rule's saved time zone, N days after arrival.                                                                                                                                                                                    |
| Set expiry   | type: code / promotion / other | Marks the message as that expiry type, so Email Expiry treats it per the owner's existing Settings for that type (if the type is turned off there, nothing is deleted — the editor says so).                                                                             |
| Create task  | due: today / none              | New `task_items` row in the Inbox (`project_id NULL`): content = subject (or "(no subject)"), description = `From: <sender name> <address>` (Cookie-Web has no per-email link to point at). "Today" is the arrival date in the rule's time zone.                         |
| Send push    | —                              | The message notifies (browser + ntfy, if subscribed) even in a muted thread or a category with notifications off. Never for spam, blocked senders, or mail that is archived/snoozed.                                                                                     |

### Invalid combinations (blocked in the editor and rejected by the API)

- Mark done + snooze, mark done + send push, snooze + send push (the push
  could never fire).
- Star + set expiry (starred mail never expires).
- More than one set category, snooze, set expiry or create task in one rule.
  Several add-tag actions are allowed (different labels). Max 10 actions.

- Snooze + set expiry (snoozed mail never expires: the expiry function
  requires `scheduled_for IS NULL`). _Design call._

### Which mail actions run on (design call)

- Rules only act on mail with `screening_status = 'allowed'` from senders
  that are not blocked. Add tag and mark done keep their current behaviour.
- Star, set category and snooze apply when the mail is stored, like tags.
  If the classifier later marks the mail spam, those stay as they are. Spam
  mail is hidden from the inbox anyway, and nothing visible results.
- **Create task** and **send push** from conditions rules are held until
  classification finishes. They are recorded at store time and carried out
  in enrich.js only if the verdict is not spam. If classification fails for
  good, the retry sweep's final outcome decides. On the fallback path (the
  sweep gives up), they run as not-spam, the same way notifications are
  released after 5 minutes today.

### Paper Trail and expiry (design call)

Paper Trail mail stays protected: a rule's expiry does not delete receipts.
The rule simulator marks this as "won't expire: Paper Trail".

### Several rules matching one message

All matching rules apply, in rule creation order. Last write wins for
category / snooze / expiry. If any matching rule marks done, the message is
done (and is not snoozed or pushed by another rule) — this is a cross-rule
rule the builder enforces at apply time, not just in the editor.

Across the two kinds (design call): AI rules run later and simply write
last. When an AI rule runs on mail that is already done, it skips its snooze
and push. When an AI rule marks mail done, it clears any snooze and drops any
pending forced push. Nothing records per-rule provenance beyond what exists
today.

Category, owner versus rules (design call): a category the owner picks by
hand always wins. Conditions rules set the category at store time, before
the owner can act. An AI rule's category is applied in the same transaction
as the classifier's pick and takes its place. It keeps the existing
`category_id IS NULL` guard, so a hand-picked category is never overwritten
and no provenance column is needed.

## How it gets made (owner-approved shape, builder's details)

### Schema (one migration)

- `label_rule_actions (id, rule_id → label_rules ON DELETE CASCADE, type,
label_id → labels ON DELETE CASCADE NULL, category_id → email_categories ON
DELETE CASCADE NULL, days int NULL, expiry_type text NULL, task_due text
NULL, position int)`, with a CHECK per type that exactly its parameters are
  set. RLS enabled + REVOKE ALL, like every other table.
- Backfill one action row per existing rule from `label_rules.action` /
  `label_id`. Keep those two columns for now (read-compat for one deploy);
  drop them in a later migration. _Builder: the old columns' CHECK
  constraints must be relaxed so new multi-action rules can leave them at a
  neutral value._
- `label_rules.time_zone text` — the browser's IANA zone, sent on every rule
  save; used for snooze and task "today". Default `'UTC'` for backfilled rows.
- Rule-set expiry must survive classification: enrich.js's `message_ai`
  upsert currently replaces `expiry_type` with the classifier's. Add a
  `messages.rule_expiry_type` (same CHECK) and make `message_expires_at()` use
  `COALESCE(rule_expiry_type, ai.expiry_type)`. _Builder's call on exact
  shape, as long as the classifier can't overwrite the rule's value and the
  reader notice and sweep stay on the one shared function._
- Push-through: the notification-event trigger skips muted threads at insert,
  and the claim queries (`cookie-web-notifications` notificationEvents.js and
  ntfy.js) filter muted threads and categories with notifications off. Add a
  `force_notify boolean` on `browser_notification_events` and
  `ntfy_notification_events`; the push action inserts/updates the event rows
  with it set, and the claim queries skip only the mute/category checks when
  it is true. Spam, blocked-sender, archived, deleted and snoozed checks stay.

### Ingest

- `rules.js` and `enrich.js` share one action applier (e.g.
  `shared/ruleActions.js`) so the two paths cannot drift. AI-rule tags keep
  `source = 'ai'`.
- Every action is scoped to the message's `user_id`; category and label ids
  are already owned by the user (enforced on save, re-checked by the FK join
  at apply time).

### API (`cookie-web-labels/src/labelRules.js`)

- Rules carry `actions: [{type, ...params}]` on read and write. Requests that
  still send `action`/`label_id` are accepted and translated into one action,
  so an un-updated Cookie-Web tab keeps working across the deploy.
- Validation: the combination rules above, ownership of every label/category
  id, 1–10 actions.

### Cookie-Web (Settings → Rules)

- The "Then" select becomes an ordered list of action rows with
  "+ Add action" and remove buttons; each row shows its parameter control
  (label picker, category picker, days 1–30, expiry type, task due).
  Disallowed combinations are hidden from the add menu with a one-line
  reason when relevant.
- The rules list summarises actions ("Tag Receipts · Star · Push").
- The rule simulator lists every action that would run for each sample.
- The AI drafter returns `actions` too.

## Approaches considered

1. **Separate actions table, many actions per rule** — chosen. Clean
   per-action parameters with real FKs and CHECKs, matches the existing
   conditions table, and the owner wants one rule doing several things.
2. **More columns on `label_rules`, still one action per rule** — smallest
   change, but needs one rule per action for the common "tag + star + push"
   case, and a sparse column per parameter.
3. **`actions jsonb` on `label_rules`** — flexible, but loses the FKs that
   make a deleted label/category clean up after itself, and the schema
   elsewhere avoids jsonb for relational data.

## Rollout

Migration first (Worker deploy refuses unapplied migrations), then
cookie-web-labels, mail-app-ingest, cookie-web-notifications, cookie-web-ai
— one at a time, checked with real traffic — then Cookie-Web.
cookie-web-labels goes first because the old labels Worker writes only the
legacy action/label_id columns, which the new mail-app-ingest no longer reads,
so a rule edited in between would be ignored.

## Left to the builder

Exact migration and column names, the shared applier's module shape, the
editor's exact layout within the existing Settings styles, test structure,
and the drop of the legacy `action`/`label_id` columns in a later change.
