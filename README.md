# Cookie Workers

This repository hosts Cookie's independently deployable Cloudflare Workers. Each Worker owns its source, tests, generated environment types, local secret template, and Wrangler configuration under `workers/<name>/`. Root tooling discovers those directories, so adding a Worker does not require another package or CI workflow. The one list to keep is [`workers/manifest.json`](workers/manifest.json), which the `Deploy` workflow reads: a Worker deploys only when it has an entry there, and a test fails while the manifest and the directories disagree.

## Workers

| Worker                                                         | Triggers                             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`cookie-web-ai`](workers/cookie-web-ai)                       | HTTP (browser)                       | AI writing for Cookie-Web's SPA — `POST /compose` (reviewable email drafts and reusable snippets; never sends mail), `POST /summarize` (owner-scoped one-line summaries persisted on `threads` with newest-message freshness) and `POST /document` (a title plus Editor.js blocks for the Documents app's "AI document" option; the SPA saves them through `cookie-web-tasks`). All share one Postgres-backed 'ai' rate-limit scope. `POST /compose-suggest` (the composer's writing suggestions) has a scope of its own. Replaces Cookie-Web's `api/compose.js` + `api/summarize.js`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`cookie-web-automations`](workers/cookie-web-automations)     | HTTP (browser), cron every 5 minutes | The Automations app's API and its runner — `GET/POST/PATCH/DELETE /automations`, `POST /automations/run` and `GET /automation-runs`. An automation is an AI Task on a cron schedule; each cron tick runs the ones that have come due, by giving the task to a model with Cookie MCP's built-in tools, and records what they did. The Todoist sync, the AI Today refresh and the news picks are automations it sets up itself. See [Automations](#automations).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`cookie-web-calendar`](workers/cookie-web-calendar)           | HTTP (browser)                       | The Calendar app's API — `GET/POST/PATCH/DELETE /calendar-events` (with recurring-series expansion, range windowing, and an `action=interpret` natural-language AI path) and `/calendars` (CRUD, default seeding, ICS subscription sync via `action=sync`, and the default calendar for new events via `PATCH` with `defaultCalendarId`), plus `/google-calendar` (Google sign-in, calendar selection and per-calendar colours) with the selected Google calendars' events merged live into `/calendar-events` and editable through it. Replaces Cookie-Web's `api/calendar-events.js` + `api/_lib/calendars.js`/`calendarSync.js`/`calendar-ai.js`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [`cookie-web-drafts`](workers/cookie-web-drafts)               | HTTP (browser)                       | Server-side composer drafts — `GET /drafts`, `GET/PATCH/DELETE /drafts/:id`, `PUT /drafts/:id/star`, `POST /drafts`. Backs the SPA's Drafts view and the composer's autosave, which replaces the whole draft on every save rather than merging fields. Drafts are their own table (migration 0061), not `messages` rows: a draft is empty when created, has no sender, recipients, thread or sent time, and is rewritten every few seconds while someone types.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`cookie-web-emails`](workers/cookie-web-emails)               | HTTP (browser)                       | The mailbox list itself — `GET /emails` (keyset-paginated folder listing: inbox, sent, spam, snoozed, done, starred, label), `GET /emails/state` (unread badge, Spam/Snoozed folder counts + Realtime channel identity bootstrap, previously `?resource=state`) and `GET/PUT /emails/spam-retention` (how many days spam and blocked mail are kept, 1–365, default 30, stored in `users.prefs`) and `GET/PUT /emails/expiry` (which types of short-lived mail are deleted, and after how many days). Replaces Cookie-Web's `api/emails.js`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`cookie-web-labels`](workers/cookie-web-labels)               | HTTP (browser)                       | Label and label-rule CRUD for Cookie-Web's SPA — `GET/POST/PATCH/DELETE /labels` and `/labels/rules`. Previously multiplexed behind `api/labels.js?resource=rules` in Cookie-Web's own Vercel deployment purely to stay under Vercel Hobby's 12-function cap; here each is its own clean route.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`cookie-web-messages`](workers/cookie-web-messages)           | HTTP (browser), half-hourly cron     | Message read/label/flag/spam-report/unsubscribe and attachment download for Cookie-Web's SPA — `GET/POST/PATCH /messages` (a message's conversation is the newest 50 messages of its thread, oldest first; `POST` with `action: update_labels` adds and removes several labels in one transaction, and it, `add_label` and `remove_label` touch only user labels, answering 404 for a system label; `PATCH` accepts `is_spam`, the user's own verdict, written to `message_ai.spam_verdict` with `provider = 'user'` so enrichment never overturns it), plus `/messages/attachment`, `/messages/contacts`, `/messages/calendar-invite` (the event a calendar attachment describes and, for an invitation, where it stands — see [Calendar invitations](#calendar-invitations)) and `GET /messages/subscriptions` (one row per sender whose mail carries a `List-Unsubscribe` header, with the newest message to unsubscribe through and when the person unsubscribed; a confirmed unsubscribe is recorded in `sender_unsubscribes`, migration `0115`) and `GET /messages/attachments` (the attachment library: every file the mailbox received or sent, newest first, 100 to a page with `before=<nextCursor>`; `q=<words>` keeps the files whose name, email subject or correspondent contains the words; `direction=received                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | sent`keeps one side, and pictures that belong to an email's body are left out unless`embedded=1`; nothing is stored for it). Previously multiplexed behind `api/messages.js?resource=...`for the same Vercel Hobby function-cap reason as`cookie-web-labels`. The cron refreshes every followed RSS feed last fetched more than 20 minutes ago, oldest first and five at a time, up to 500 feeds or 10 minutes a run; the next run starts with any left over. |
| [`cookie-web-send`](workers/cookie-web-send)                   | HTTP (browser, flusher cron)         | Outbound mail — `POST /send` (immediate delivery through Cloudflare Email Sending with a per-minute quota and a 300-a-day cap on sends and schedules, idempotency keys, stored sent copy, read-receipt pixel, and best-effort Meilisearch indexing, or a queued scheduled send given `sendAt`), `GET/DELETE /send/scheduled`, `POST /send/attachments` and `DELETE /send/attachments/:id` (composer uploads for clients without Vercel's Blob SDK — see [Composer attachment uploads](#composer-attachment-uploads)), `POST /send/invitation-reply` (answers a calendar invitation — see [Calendar invitations](#calendar-invitations)), `POST /send/confirmation` (the owner's one-email send confirmation for an MCP agent; see [Agent send confirmations](#agent-send-confirmations)), and `POST /send/flush` (bearer-token protected; driven by scheduled-send-flusher over a service binding). Queuing a send arms the `ScheduledSendClock` Durable Object, whose alarm delivers it at its scheduled time; the flush route is the safety net. Replaces Cookie-Web's `api/send.js`, its last Vercel function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`cookie-web-search`](workers/cookie-web-search)               | HTTP (browser)                       | Unified search and the assistant — `GET /search` (mail by default, or `scope=all\|mail\|documents\|tasks\|events\|files`. Calendar matches use live, owner-scoped PostgreSQL rows with literal title, location and description terms, `after:` inclusive and `before:` exclusive. Pass the browser IANA `timeZone` for floating times (UTC fallback). File text uses PostgreSQL full-text search. Other sources use Meilisearch. `mode=keyword` pins `semanticRatio` to 0 for the quota-free type-ahead path) `POST /ask` (retrieve-then-answer over the owner's mail with sources, as one JSON response) and `POST /chat` (the assistant drawer: Meilisearch conversational search over mail, documents and tasks, scoped to the owner by a per-request tenant token, plus live event matches in the supplied `timeZone`; see RUNBOOK). Shares the 'ai' rate-limit scope. Replaces Cookie-Web's `api/search.js` + `api/ask.js`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [`cookie-web-tasks`](workers/cookie-web-tasks)                 | HTTP (browser), hourly cron          | AI Today, digest, and news (`GET/POST /tasks`), on-demand triage refresh (`/tasks/refresh`), the day's news picks (`/tasks/news-picks/refresh`), owner-only model/schedule preferences (`/tasks/enrichment-settings`), news personalization and daily-note defaults (`/tasks/interests`, `/tasks/daily-note-seed`), document image uploads (`/tasks/image-upload`), the Tasks app's projects, tasks, labels, saved filters and per-task discussion threads (`/projects`, `/task-items`, `/task-labels`, `GET/PUT /task-filters`, `/task-comments` — see [Task comments and attachments](#task-comments-and-attachments); and `GET/POST/DELETE /task-dependencies`, which marks a task as blocked until another is completed: a task is blocked while any task it waits on is open, each listed task carries `blockedBy` and `isBlocking`, links that would loop or join a task to its own parent or sub-task are refused, and the filter terms `blocked` and `blocking` find them), its Todoist sync (`GET/PUT/DELETE /tasks/todoist`, `POST /tasks/todoist/sync`, with the schedule kept by `cookie-web-automations`, where the Todoist Sync automation starts as hourly between 07:00 and 20:00 local time — see [Todoist sync](#todoist-sync)), and the full Documents feature — folders, documents, templates, and Meilisearch hybrid search over the `documents` index (`GET/POST/PATCH/DELETE /documents`), plus uploaded files in the same folder tree (`GET/POST /files`, `GET/PATCH/DELETE /files/:id`, `GET /files/:id/content`; `GET /files?q=<words>` searches file names across every folder; bytes in the private `cookie-files` R2 bucket, served only through the Worker). Previously multiplexed behind `api/tasks.js?resource=...` for the same Vercel Hobby function-cap reason as `cookie-web-labels`; this is the largest of the three multiplexing-removal Workers. Its image upload was also redesigned to use the Web-standard `Request.formData()` instead of Cookie-Web's original hand-rolled multipart parser. |
| [`cookie-web-notifications`](workers/cookie-web-notifications) | HTTP (browser)                       | Browser-notification event claim/ack for Cookie-Web's SPA — `POST /notification-event`. A 30-second lease (`claim`) guarantees exactly one tab shows a new-mail notification, and `ack` deletes the event once shown. Replaces Cookie-Web's `api/notification-event.js`. Also the ntfy settings (`GET/PUT/DELETE /ntfy`, `POST /ntfy/test`) and the every-minute cron that publishes queued new-mail alerts to each user's ntfy server — see [ntfy notifications](#ntfy-notifications).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`cookie-web-receipts`](workers/cookie-web-receipts)           | HTTP (browser, email clients)        | Read receipts — `GET /read-receipts`. Serves the unauthenticated 1×1 tracking pixel embedded in sent mail (`?token=`, per-IP flood-guarded, response identical for any token so mailbox state never leaks) and the SPA's authenticated receipt-status read (`?messageIds=`). Replaces Cookie-Web's `api/read-receipts.js`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`cookie-mcp`](workers/cookie-mcp)                             | HTTP (MCP clients)                   | Remote MCP server for Claude, Codex, Hermes and other MCP clients at `https://mcp.infinitywave.online/mcp`: 42 `cookie_` tools over mail, labels, drafts and sending, calendar, tasks and documents. See [Cookie MCP server](#cookie-mcp-server).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`file-indexer`](workers/file-indexer)                         | Cron every minute                    | Indexes uploaded and attached PDFs and Word files, including English text recognition on scanned PDF pages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`mail-app-ingest`](workers/mail-app-ingest)                   | Email, queue, scheduled              | Parse and store inbound mail, forward the original, and enrich the stored copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`blog-email-publish`](workers/blog-email-publish)             | Email                                | Turns an email from the blog's owner into a Markdown article committed to the blog repository. See [Blog email publishing](#blog-email-publishing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [`data-enricher`](workers/data-enricher)                       | HTTP (`cookie-web-tasks`), manual    | Builds inbox triage and news and checks [Commitments](#commitments) for the mailbox owner. It has no cron of its own: `cookie-web-automations` schedules it as the AI Today Refresh automation (to begin with every day, hourly from 09:00 to 19:00 Europe/London), through `cookie-web-tasks`' `/tasks/refresh`. The [News Picks](#news-picks) automation runs its picks the same way. It defaults to `gpt-6-luna`. Feeds Cookie-Web's AI Today page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`scheduled-send-flusher`](workers/scheduled-send-flusher)     | Scheduled (every 15 minutes)         | Safety net behind cookie-web-send's `ScheduledSendClock` alarm: calls `POST /send/flush` so retries, expired leases and a lost alarm still go out, and runs the housekeeping sweeps; owns no mail-sending logic itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

`cookie-web-ai` also provides authenticated `POST /rule-draft` with
`{ "instruction": "Tag receipts as Finance" }` (1–1000 characters). It returns an
unsaved `{ draft, model }` using the existing compose model and shared AI quota.
Only the owner's user-label IDs/names are supplied to the model. Generated fields,
matcher limits and label ownership are checked before returning the draft; an
unknown tag remains unselected for user review. Unsupported requests return 422;
invalid model output or upstream failures return 502. No rule or email writes
occur here: the frontend saves the reviewed draft through `POST /labels/rules`
only when **Create Rule** is clicked. Deploy `cookie-web-ai` before the updated
frontend; no migration or new secret is needed.

The Rule Simulator accepts the same draft criteria and action with an optional
`after` cursor. `cookie-web-labels` handles `POST /labels/rules/preview` for
conditions. The first page includes `total` and `affected` counts. Each page
returns up to 20 matching summaries and a `nextCursor`. For AI prompts,
`cookie-web-ai` handles `POST /rule-preview` and returns the number `checked`,
matching summaries and a cursor. Each request evaluates up to five emails
against the draft alone using the delivery classifier. The separate
`rule-preview` quota allows two requests per minute per user. Both endpoints
exclude sent, deleted, held, blocked and spam messages. Neither updates mail or
rules. Deploy both HTTP Workers before Cookie-Web. No migration is needed.

`cookie-web-ai` also provides authenticated `POST /compose-suggest` for the
composer's writing suggestions (greyed-out text after the caret, accepted with
Tab). The body is `{ "text": "Hi Sam,\nThanks for", "to": "…", "subject": "…",
"replyToMessageId": "…" }`: `text` is the message up to the caret (required; the
last 1,500 characters are used) and the rest is optional context. A reply's
original message is loaded only when it belongs to the caller and is not held by
screening. It returns `{ "suggestion": " your email." }`, the exact characters to
insert, or an empty string when the model has nothing likely to offer. Nothing is
stored. The call uses the compose model (`OPENAI_COMPOSE_MODEL`, default
`gpt-6-luna`) with `reasoning.effort` set to `none` and a four-second timeout, so
an answer arrives while it is still useful. Because the composer asks on every
typing pause, the route has its own quota (scope `compose-suggest`, 30 a minute
per user) instead of the shared `ai` one; over it, the answer is 429 and the
composer stops asking for a minute. An upstream failure is 502. Deploy
`cookie-web-ai` before the frontend that calls it; no migration or new secret is
needed.

`cookie-web-ai` also provides authenticated `POST /reply-coverage` for
Cookie-Web's Reply Coverage, which holds a reply that leaves a question open.
The body is `{ "replyToMessageId": "…", "text": "…" }`: the message being
answered, which must belong to the caller and not be held by screening, and what
the writer wrote (the last 4,000 characters are used). It returns
`{ "unanswered": ["Can you send the signed copy by Friday?"] }`: up to five
questions or requests from the first 6,000 characters of that message, quoted in
its own words and in its order, that the reply does not address. A verdict is
kept only when the model's confidence is at least 0.8 and the quote really is in
the message, so text cannot be invented into the list. An email with nothing
that looks like a question or request answers with an empty list without a
model call or a quota claim. Nothing is stored. The call uses the compose model
with `reasoning.effort` set to `none` and a four-second timeout, because the
writer is waiting on Send. The route has its own quota (scope `reply-coverage`,
20 a minute per user); over it the answer is 429, and an upstream failure is 502.
Cookie-Web sends the reply unchecked after either. No migration or new secret is
needed.

`cookie-web-ai` also provides authenticated `POST /meeting-follow-through` for
Cookie-Web's Meeting Follow-through, which reads the notes in a document and
suggests what should happen next. The body is
`{ "document": { "id": "…", "title": "…", "blocks": [...], "tabs": [{ "title", "blocks" }] }, "today": "YYYY-MM-DD" }`:
the editor's current draft of a document the caller owns (up to 500 blocks per
tab, 1 MB and 40,000 characters of text across every tab; longer notes are
refused with 400 rather than cut). When `tabs` names more than one tab, the
notes include every tab under its title. It returns
`{ "tasks": [{ "title", "owner", "mine", "dueDate" }], "decisions": ["…"], "emails": [{ "to": ["…"], "subject", "body" }] }`:
at most 20 tasks, 15 decisions and 5 emails. `owner` is the name the notes give,
`mine` says whether the task is the note-taker's (always true when no owner is
named), and `dueDate` is set only when the notes give a day. `to` holds names or
addresses as the notes write them; Cookie-Web matches names to contacts. Tasks
already made from the document (`task_items.source_document_id`, migration
`0134`) and decisions already listed under a "Decisions" heading are left out.
Nothing is stored, created or sent by this route. A document with almost no text
answers with empty lists without a model call or a quota claim. The route has
its own quota (scope `meeting-follow-through`, 4 a minute per user); over it the
answer is 429, and an upstream failure is 502. The model is the compose default,
or `OPENAI_FOLLOW_THROUGH_MODEL` when set. No new secret is needed.

`cookie-web-tasks`' `POST /files` also takes `source_attachment`, the id of an
email attachment, for Cookie-Web's Save to Documents: the browser reads the
attachment's bytes and uploads them as an ordinary file, and the row records the
attachment and its message (`document_files.source_attachment_id` and
`source_message_id`, migration `0135`). The attachment must belong to the
caller's own mail (404 otherwise). The same attachment is kept once per folder:
a second save into that folder answers 409 with
`{ "error": "Already saved there", "file": {...} }` before a byte is stored.
Two saves that overlap are taken one at a time (a lock per attachment), so the
one that arrives second gets the same 409 and its bytes are removed again.
Every file the Worker answers with (`GET /files`, `GET` and `PATCH /files/:id`)
carries `source_email`: `null` for a file that came from no email,
`{ "deleted": true }` when its email is in Trash or gone, and otherwise
`{ message_id, subject, from_name, from_address, sent_to, sent_at, is_sent, is_unread, is_starred, is_archived }`,
which is what the reader needs to open the email. The email keeps its
attachment; deleting either leaves the other. Merge the migration and wait for
`Migrate Database` before deploying `cookie-web-tasks`, and deploy it before the
frontend. No new secret is needed.

`POST /task-items` on `cookie-web-tasks` accepts `sourceDocumentId`, a document
the caller owns (404 otherwise), and names it on the new task as
`sourceDocument: { id, title }`. `GET /task-items?view=detail` returns the same
field, or `null`. Deleting the document keeps the task
and clears the link.

`POST /compose` sets `reasoning.effort` to `none` on a reasoning model, as
`cookie-web-calendar`'s natural-language event drafts do: reasoning tokens share
the call's output allowance (700 tokens for a draft, 500 for an event) and could
use all of it, leaving an incomplete response with no draft.

The `data-enricher` triage policy adapts Eric Porres's MIT-licensed [Email Triage Skill](https://github.com/ericporres/email-triage-plugin): **Reply Needed** and **Review** messages are shown individually, while **Noise** is summarized by category and omitted from AI Inbox rows. Cookie applies the policy to its own Postgres mailbox through the OpenAI Responses API; it does not embed the Claude plugin or depend on Gmail MCP at runtime.

## Spaces

Apply `0163_spaces.sql` before deploying `cookie-web-search` and then Cookie-Web.
`GET /spaces` lists the account's Spaces. `POST /spaces` accepts a title, icon
and up to 200 ordered, distinct `{kind, id}` references. `GET /spaces/:id`
resolves current display metadata. Send the returned revision with replacements
(`PUT`), deletion (`DELETE`) and questions (`POST /spaces/:id/ask`, with
`question`). A stale revision returns 409. Deletion leaves source records intact.

Space questions use the existing ask model and AI quota. Only live owned
members are eligible. The excerpt budget is 60,000 characters in total and
6,000 per item. Files contribute one ranked indexed chunk where available.
No new bindings or search reindex are required.

## Search inside files

Apply `0148_file_search.sql` before deploying `file-indexer`, `cookie-web-search`,
`cookie-web-messages` and `cookie-web-tasks`. The migration queues existing
PDFs, DOCs and DOCXs and tracks changes to private uploads and mail attachments.
No Meilisearch rebuild or additional API key is needed. The indexer uses
Hyperdrive and the `cookie-files` R2 bucket.

Every minute the indexer leases up to five files. It reads embedded text with
PDFium or word-extractor. On PDF pages with no text or little text and images,
it runs Tesseract with bundled English data. A run processes up to 40 PDF pages
or two scans before saving its position. The limits are 25 MiB per object,
100,000 characters per PDF page, one million per Word document and 16 MiB of
expanded DOCX XML and relationships (48 MiB across all archive entries). Password-protected or corrupt files may yield no text.
A failed attempt retries after ten minutes. Items with `attempts = 3` and
`next_attempt_at IS NULL` are parked. For a transient failure, reset `attempts`
to zero and `next_attempt_at` to `now()` on the affected `file_search_items`
row after its lease has expired.

`GET /search?scope=files&q=...` and unfiltered `scope=all` return the best
matching passage per file. Ownership and mail visibility are checked live.
A source deletion cascades to its chunks. `POST /chat` includes up to five
untrusted excerpts and streams file citations. The mail-only `POST /ask` also
uses attachments. The file and attachment pickers include content matches.

## AI Today evening review

`GET /tasks/evening?date=YYYY-MM-DD&timeZone=Europe/London` reads local-day task
completions, received mail marked Done, open commitments and the next dated
reminder from open tasks and promises. It prioritises bills and payments over
other deadlines within seven days. The browser combines reserved task times
and up to 50 untimed tasks due by tomorrow with the calendar. Planning uses
`PATCH /task-items` with `ifOpen`, `ifDueDate` and `ifUnscheduled` to avoid
moving changed, blocked, timed or recurring tasks. Deploy `cookie-web-tasks`.
No additional cron, migration or model call is needed.

## Smart Snooze

Migration 0151 adds an optional condition to a received message. Deploy
`cookie-web-messages`, `cookie-web-emails` and `cookie-web-search` after the migration. PATCH
`/messages` with `id` and `smart_snooze` containing `kind` and `target`.
For `reply`, supply an email address. For `task`, use an open task ID from
`GET /messages/snooze-tasks?message=<id>&q=<text>`. For `event`, supply a
stored timed event or occurrence ID and the browser's IANA `timeZone`.
A regular `scheduled_for` patch replaces the condition. Set `smart_snooze` to
null to return either a timed or conditional snooze to Due Today using the server clock.

An allowed inbound message in the same thread from that address, a task
completion (including a recurring occurrence) or deleting a task sets
`scheduled_for` to now. Pending reply and task waits use a finite year-9999
timestamp for existing folder predicates. Meetings use the actual end,
following edits to the stored event. Deleting the event, removing the chosen
occurrence or replacing the series releases the wait. Due rows page by wake
time. The first inbox page and state expose `nextMeetingWake` for live refresh.

## Commitments

Apply `migrations/0128_commitments.sql` before deploying `data-enricher` and
`cookie-web-messages`, then release Cookie-Web. Both Workers use their existing
`OPENAI_API_KEY` and the mailbox's AI Today model.

The AI Today automation checks the owner's recent mail with each refresh.
The legacy digest-only call skips this work. The messages Worker also accepts
authenticated requests at `/messages/commitments` for the caller's mailbox.

- `GET` lists up to 500 records with open promises first, followed by recent history.
- `POST` checks another batch and returns `checked` and `more`. Each mailbox can
  request four manual checks per minute.
- `PATCH` accepts `{ "id": "<commitment UUID>", "status": "completed" }`.
  The other statuses are `dismissed` and `open`. Changes affect only tracking.

Each pass considers up to 120 unchecked messages from the past 30 days,
including sent and archived mail. Deleted, held, blocked and spam messages
are excluded from scans and the list. An English phrase filter selects
possible promises and includes later replies in the same thread. The AI
request contains up to 24 authored excerpts (first 2,400 characters each)
and 48 related open quotes with dates, directions and numeric thread references.
It omits address fields and attachments and sets `store: false`.

A new promise needs an exact source quote. Completion needs evidence in
a later message in that conversation. Progress reports leave the promise open.
The scan and its changes commit together, so failed requests can be retried.
A promise stays on file past the scan window and later replies can close it.
Hard-deleting its source removes the record.

### Commitments as tasks

`migrations/0147_task_source_commitment.sql` lets a commitment become a task.
Apply it before deploying `cookie-web-tasks` and `cookie-web-messages`.

- `POST /task-items` accepts `sourceCommitmentId`. It answers 404 for a
  commitment that is not the caller's, and 409 when the commitment already has
  a task or is no longer open. The created item and `view=detail` carry
  `sourceCommitment: { id, messageId, subject }`.
- `GET /messages/commitments` gives each record `taskId`, the task made from
  it, or `null`.
- A trigger keeps the two in step on every path, Todoist sync included.
  Completing the task, or an occurrence of a repeating one, completes an open
  commitment. Reopening the task reopens the commitment only if the task
  completed it. A commitment closed by later mail or by hand stays closed, and
  a dismissed one is left alone. Deleting the task brings
  the commitment back. Deleting the commitment keeps the task without the link.

To run the PostgreSQL tests, run `npm run test:db -- commitment` (see
[Database tests](#database-tests)). The tests use simulated model responses.

## Impersonation Guard

Deploy `cookie-web-messages` before Cookie-Web. No migration is needed.
`GET /messages/contacts` adds `familiar` to each autocomplete entry.
An exact sender decision takes precedence. Otherwise, a sent message or
allowed, non-spam mail received on at least two separate UTC days establishes
the address. Deleted messages are excluded. The browser uses that history to
compare names and domains without treating every first-time sender as known.

## Private notes

Apply `migrations/0129_private_notes.sql` before deploying `cookie-web-messages`,
then release Cookie-Web. The messages Worker serves the signed-in owner's notes
on their own mail at `/messages/notes`:

- `GET ?messageId=<UUID>` lists every note in that message's conversation, oldest
  first (up to 500). `messageId` is `null` on a note about the whole conversation.
- `POST` accepts `{ "messageId": "<UUID>", "scope": "message", "body": "..." }`;
  the other scope is `conversation`. It returns `201` with the `note`.
- `PATCH` accepts `{ "id": "<note UUID>", "body": "..." }`.
- `DELETE ?id=<note UUID>` returns `204`, also when the note is already gone.

A note is plain text of 1 to 10,000 characters. Notes have their own table, which
sending, quoting, search, AI features and `cookie-mcp` do not read. Permanently
deleting a message or conversation deletes its notes.

To run the PostgreSQL tests, run `npm run test:db -- private-notes` (see
[Database tests](#database-tests)).

## Thread changes

Apply `migrations/0130_thread_read_through.sql` before deploying
`cookie-web-messages`, then release Cookie-Web. The Worker reads the new column
on every `GET /messages`, so deploying it first breaks the reader.

`threads.read_through_at` is the arrival time of the newest message the owner has
seen in a conversation. `GET /messages?id=<UUID>` returns it as
`thread_read_through` (`null` until the conversation is first opened) and gives
each `thread` entry a `received_at` to compare with it. Both are UTC with
microseconds, so they compare as text. Mail released from sender screening counts
as arriving when it was released (`messages.released_at`, stamped by a trigger).
A conversation over the 50-message limit keeps unread arrivals first.

`POST /messages` with `{ "id": "<message UUID>", "action": "read_thread",
"read_through": "<received_at>" }` moves the mark and returns `thread` with its
`id` and `read_through`. The mark never moves back or past the current time.
Reading a message does not move it; the client says what it showed.

To run the PostgreSQL tests, run `npm run test:db -- thread-read` (see
[Database tests](#database-tests)).

## HTTP health checks

The twelve `cookie-web-*` API Workers and `cookie-mcp` expose public
`GET /health` and `HEAD /health` liveness routes, before authentication and
dependency setup. They return `200`, `Cache-Control: no-store`, and
`{"status":"ok","commit":"<sha>"}` (no body for HEAD). `commit` is the one the
`Deploy` workflow deployed, and is absent from a Worker published any other way.
Cookie-Web's release waits until every Worker here has the commit it needs
(its README, "Releasing after the Worker"). Other methods receive `405`.
Existing application routes and internal service-binding authorization remain
unchanged. No new binding or secret is required.

Cookie-Web's `/api/health` aggregates all thirteen routes, with separate
Postgres and Meilisearch checks. Deploy these Workers before the companion web
endpoint; the aggregate reports `503` until every monitored route responds. One
run's result answers every request to that function instance for the next 30
seconds.
These probes do not execute cron/email handlers or call paid upstream APIs.

## Repository structure

```text
workers/
  manifest.json                 deploy manifest: one entry per Worker
  workers.json                  Worker name -> public base URL, generated from the manifest
  <name>/                       one directory per Worker, e.g. mail-app-ingest/
    src/                        index.js is the entry; the largest Workers group modules in folders
    test/
    wrangler.jsonc
    jsconfig.json
    worker-configuration.d.ts
    .dev.vars.example
shared/                         modules more than one Worker imports
  contracts/                    zod schemas of API responses and request bodies
  test/                         test helpers and tests of shared modules
contracts/
  api.schema.json               JSON Schema bundle generated from shared/contracts/
migrations/
  0001_initial_email_schema.sql
  migrate.sh                    applies pending migrations
  pending.sh                    lists migrations a database has not recorded
scripts/
  workers.mjs                   list, dev, types, dry-run, deploy one Worker locally
  deploy.mjs                    what the Deploy workflow runs
  test-database.sh              npm run test:db
  contracts.mjs                 npm run contracts
test/
  repository/                   tests of the root tooling and the deploy manifest
  database/                     the migrated test database the database suites copy
.github/workflows/              ci.yml (Lint and Test), migrate.yml, deploy.yml, search workflows
```

A directory is a Worker capsule when it contains `workers/<name>/wrangler.jsonc`. All capsules share the root dependency graph and lint, typecheck, and test configuration. Put code in a shared root module only after at least two Workers actually use it.

## Worker commands

Every command requires an explicit Worker name or `--all`. `npm run deploy` takes one Worker name and refuses `--all`; it runs `wrangler deploy` from your machine without the manifest's secret sync, version tag or health check, so production deploys go through the `Deploy` workflow ([Deployment](#deployment)).

```sh
npm run workers
npm run dev -- mail-app-ingest
npm run dev:all
npm run types -- --all
npm run dry-run -- --all
npm run deploy -- mail-app-ingest
```

`dev:all` passes every discovered configuration to one Wrangler development session, which supports service bindings between Workers. `dry-run --all` and `types --all` run once per Worker and stop on the first failure.

To add a Worker, create `workers/<name>/src/index.js`, `wrangler.jsonc`, `jsconfig.json`, tests, `.dev.vars.example`, and generated `worker-configuration.d.ts`. The directory name and Wrangler `name` must match and use lowercase letters, numbers, and dashes. CI discovers, typechecks, and dry-runs the new config automatically. Add an entry to `workers/manifest.json` (deploy tier, the secrets the Deploy workflow synchronizes and the GitHub secret each comes from, and its `/health` URL or `null`) and regenerate `workers/workers.json` with `node scripts/deploy.mjs urls --write`; `test/repository/manifest.test.js` fails until both match the Worker directories, and until every GitHub secret the manifest names is passed in `.github/workflows/deploy.yml`. The manual Deploy workflow then accepts the directory name as its `worker` input.

Python capsules (`main` ending in `.py`, with the `python_workers` compatibility flag) skip `jsconfig.json` and the per-Worker TypeScript check but go through the same discovery, types, and dry-run gates. None exist today — `data-enricher` was prototyped in Python and rewritten in JavaScript because vendored PyPI packages (via pywrangler) pushed the bundle past the free-plan size cap and Python still lacks a Hyperdrive driver. If a Python Worker returns, its deploys must go through `uv run pywrangler deploy` so vendored packages ship with it.

## Error reporting

Every Worker reports uncaught failures to the same Sentry project through `Sentry.withSentry`, and the failures it catches on purpose through explicit captures. The shared policy lives in [`shared/sentry.js`](shared/sentry.js); each Worker adds a thin `src/sentry.js` that passes its name and the secrets it holds to `createWorkerSentry`. The SPA-facing API Workers share one fetch skeleton, [`shared/apiWorker.js`](shared/apiWorker.js): CORS preflight, `withUserSql`, CORS on every response, the reported 500 and the `Internal` entrypoint, inside the instrumentation chain every HTTP Worker shares ([`shared/instrument.js`](shared/instrument.js)).

- Events carry a `service` tag (the Worker name) and an `operation` tag on captured failures, so one project stays readable.
- A failure that came from Postgres or its driver also carries `db.error_code`: the SQLSTATE (`57014` for a statement timeout, `40P01` for a deadlock) or the driver's connection code (`CONNECT_TIMEOUT`, `CONNECTION_CLOSED`). Filter or alert on it by class without opening the issue.
- Workers answering more than one trigger tag each invocation `scheduled` or `http`.
- Request bodies, headers, cookies, query parameters, user identity, AI inputs and outputs, and stack-frame variables are all switched off.
- Connection strings and API tokens are stripped from messages and stack traces before capture, and from the structured log lines beside them.
- Sampling is off (`tracesSampleRate: 0`) except for the AI Worker described below.
- Without `SENTRY_DSN` the client stays disabled, so local development and dry runs report nothing. A `wrangler dev` session that does have a DSN in `.dev.vars` is still kept out: events whose stack frames point at a `.wrangler/tmp` bundle are dropped before they leave the isolate.

The `cookie-web-ai` Worker additionally samples model calls at 100%, using the
existing Sentry client and `SENTRY_DSN` for `antosik-allister/cookie-web`. Its raw
OpenAI Responses requests emit `gen_ai.chat` spans with model names, latency,
failures, and input/output token totals (cache and reasoning counts are subsets).
Document chat sends a random UUID for each chat session, reused across turns and
retries and reset when switching documents. Older clients may omit the ID.
These spans group in Sentry Conversations; transcripts remain empty because the
existing policy excludes prompts, responses, document content, and user identity.
Other span names and attributes are scrubbed before sending. No second SDK or
exporter is installed. Live ingestion still needs verification after deployment
with an authenticated Sentry MCP connection.

Both variables are the same everywhere: `SENTRY_DSN` (secret, synchronized by the `Deploy` workflow) and `SENTRY_ENVIRONMENT` (variable, set in each `wrangler.jsonc`).

### Workers Issues

Sixteen of the seventeen Workers also turn on Cloudflare's Workers Issues (`observability.issues.enabled` in each `wrangler.jsonc`). It groups uncaught exceptions, failed invocations, `5xx` responses and error-level logs in the Cloudflare dashboard, with no SDK. Sentry stays the place for scrubbed error reports; Issues is the platform's own view of the same failures.

- Every capsule states the key, because a Wrangler deploy without it turns Issues off. It needs Wrangler 4.134.0 or later.
- `cookie-web-calendar` sets it to `false`. Its feed URLs carry bearer tokens, Issues keeps request details with each occurrence, and it has no redaction setting.
- Occurrence details are kept for seven days. No automation forwards them anywhere; add one in the dashboard only after checking what its payload contains.

## Tracing

Every Worker except `cookie-web-calendar` exports Cloudflare's automatic
Workers traces over OTLP to Honeycomb (EU), one dataset per Worker, through the
`honeycomb-traces` destination configured in the Cloudflare dashboard (the
`observability.traces` block in each `wrangler.jsonc`). Cloudflare records the
handler invocation, every outbound `fetch` and every `hyperdrive_connect`; no
OpenTelemetry SDK is installed. [`shared/tracing.js`](shared/tracing.js) adds
the rest through the runtime's `tracing` API, and all of it is a no-op when an
invocation is not sampled or tracing is off:

- Request spans are renamed from the bare method to `GET /messages/{id}` and
  carry `http.route`, so health probes (`/health`) and real routes can be told
  apart. Identifier segments (UUIDs, numbers, hex ids, long tokens) become
  `{id}` and never reach the trace.
- Each Postgres query made through `createSql` is a span named after its
  operation (`SELECT`, `INSERT`, `COMMIT`) with `db.system.name`,
  `db.namespace`, `db.operation.name`, `server.address`, the row count and, on
  failure, `error.type` (the SQLSTATE or driver code). Query text and
  parameters are never recorded ([`shared/db-tracing.js`](shared/db-tracing.js));
  `cookie.db.query.fingerprint` identifies the statement instead, with the same
  value its [query timing](#query-timings) rows carry.
- A failure a Worker caught and reported through `captureHandledException` is
  attached to the invocation span as an exception with `error.type` and
  `cookie.error.operation`, without marking the span failed.
- `mail-app-ingest` records the outcome of each delivery (`cookie.ingest.*`,
  `cookie.forward.outcome`) as counts and flags.

Span attributes follow the same policy as the structured logs: operation
names, outcomes, counts, status codes and durations only. Do not add user,
mailbox or message identifiers, addresses, URLs with tokens or SQL parameters.
Cloudflare's own `email` span does carry `cloudflare.email.from` and
`cloudflare.email.to`; that is set by the runtime and cannot be changed here.

## Cookie Web API Workers

Calendar subscriptions accept `https://` and `webcal://` feeds from known
providers, including all Apple `icloud.com` hosts (not just `p01`–`p10`). Webcal
links are normalized to HTTPS before storage and sync. The
`CALENDAR_SUBSCRIPTION_ALLOWLIST` setting replaces the built-in provider list
with comma-separated trusted hostname suffixes; missing or blank configuration
keeps the defaults. This restriction is checked on creation and refresh.
Besides **Sync now** (`action=sync`), `GET /calendars` refreshes subscriptions
by itself: after answering, it syncs the two stalest feeds last synced more than
12 hours ago, under the same per-user sync quota. Both take the reader's IANA
`timeZone` (a body field, and a query parameter), as does creating a
subscription. Event times are stored without a zone, so a feed's UTC and `TZID`
times are put on that clock, and its floating times are kept as written. Without
a `timeZone` a sync keeps the feed's own clock and `GET /calendars` refreshes
nothing.
Embedded credentials and plain HTTP are rejected. Sync checks DNS for private
addresses, refuses redirects, and caps responses at 5 MB with a 10-second fetch
timeout. The DoH precheck alone does not prevent DNS rebinding because `fetch()`
resolves again, so only add providers whose DNS you trust. The Worker also enables
[`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
to prevent same-zone requests from bypassing public routing/security settings.

`cookie-web-ai`, `cookie-web-automations`, `cookie-web-calendar`, `cookie-web-drafts`, `cookie-web-emails`, `cookie-web-labels`, `cookie-web-messages`, `cookie-web-search`, `cookie-web-send`, `cookie-web-tasks`, `cookie-web-notifications`, and `cookie-web-receipts` are different from the other Workers here: they're called directly by Cookie-Web's browser SPA (a real `fetch()` from user-facing JavaScript), not server-to-server over a bearer token. Two things follow from that, shared by all twelve (with two deliberate exceptions: `cookie-web-receipts`'s pixel route skips auth, and `cookie-web-send`'s /send/flush authenticates with the flusher's bearer secret instead — see their bullets below):

- **CORS**: every response carries `Access-Control-Allow-Origin` for allowed origins only (Cookie-Web's own production origin, `ALLOWED_ORIGIN`; a Worker whose `SENTRY_ENVIRONMENT` is not `production` also allows any `http://localhost:*` and any `https://*.vercel.app` preview deployment), and `OPTIONS` preflight requests are answered before auth runs. This logic lives in [`shared/cors.js`](shared/cors.js).
- **Auth**: both verify the same Auth0-issued access token Cookie-Web's own Vercel API already does, via `jose`'s JWKS/JWT verification (pure Web Crypto, so it runs unchanged on Workers). See [`shared/auth-jwt.js`](shared/auth-jwt.js), ported from Cookie-Web's `api/_lib/auth.js`. `AUTH0_DOMAIN` accepts a comma-separated list: every entry is an accepted issuer and the first supplies the JWKS, which is how the Auth0 custom domain (`auth.infinitywave.online`) was introduced alongside the tenant domain without a cut-over window.

Each replaces a Vercel API file; the first three routed multiple resources through a `?resource=` query param purely to stay under the Hobby plan's 12-serverless-function cap. None of these Workers has that limit, so the routes are plain:

- `cookie-web-ai` replaces `api/compose.js` + `api/summarize.js` (separate files on Vercel only because of the function-per-file model — same auth, same OpenAI key, same shared 'ai' rate-limit scope): `POST /compose`, `POST /summarize` and `POST /document`.
- `cookie-web-calendar` replaces `api/calendar-events.js` + `api/_lib/calendars.js`/`calendarSync.js`/`calendar-ai.js`: `GET/POST/PATCH/DELETE /calendar-events` and `/calendars` (was `?resource=calendars`). Its subscription sync re-uses the shared DoH-based `shared/safe-https.js` boundary (moved there from cookie-web-messages) in place of Cookie-Web's IP-pinning `safe-https.js` — same documented trade-off as one-click unsubscribe. Its Google Calendar integration (`src/googleAuth.js`, `src/googleCalendar.js`) adds `GET/POST/PATCH/DELETE /google-calendar` and the unauthenticated `GET /google-calendar/callback`. That callback only stages an encrypted authorization code; authenticated `action=complete` requires both a fresh callback handle and the initiating tab's verifier. See [Google Calendar](#google-calendar) below.
- `cookie-web-emails` serves Daily Journal highlights at `GET /emails/journal` and replaces `api/emails.js`: `GET /emails` and `/emails/state` (was `?resource=state`).
- `cookie-web-send` replaces `api/send.js` (Cookie-Web's last Vercel function): `POST /send`, `GET/DELETE /send/scheduled` (was `?resource=scheduled`), and `POST /send/flush` (was `?resource=flush`), plus `POST /send/attachments` and `DELETE /send/attachments/:id`, which are new rather than a port (see [Composer attachment uploads](#composer-attachment-uploads)). The fire-and-forget sent-mail indexing became a `ctx.waitUntil` task on its own short-lived database connection, and the idempotency-key hash moved from node:crypto to Web Crypto.
- `cookie-web-search` replaces `api/search.js` + `api/ask.js` and their shared retrieval stack (`api/_lib/retrieval.js` and `rank-fusion.js`, both since deleted along with the pgvector path — Cookie-Web keeps `query-parse.js` for its vite fixture and `api/send.js`): `GET /search` and `POST /ask` (one JSON answer; it does not stream, and `stream=1` is ignored), plus `POST /chat`, which streams Meilisearch's conversational search to the assistant drawer (needs the `MEILISEARCH_CHAT_API_KEY` secret; without it the route answers 503 "Assistant is not configured").
- `cookie-web-drafts` is new rather than a port: nothing served drafts before, since the only outbound state that survived a reload was the undo-send holding row. `GET /drafts`, `POST /drafts`, `GET/PATCH/DELETE /drafts/:id`, and `PUT /drafts/:id/star` with `{ "starred": boolean }`, which keeps a draft from the 30-day deletion without counting as an edit. Autosave writes are rate-limited per user (`drafts-autosave` scope); reads never are, so opening the Drafts view always works.
- `cookie-web-labels` replaces `api/labels.js` + `api/_lib/label-rules.js`: `GET/POST/PATCH/DELETE /labels` and `/labels/rules`.
- `cookie-web-messages` replaces `api/messages.js` + `api/_lib/contacts.js`: `GET/POST/PATCH /messages`, plus `/messages/attachment-content`, `/messages/contacts`.
- `cookie-web-tasks` replaces `api/tasks.js` and its full dependency chain (`api/_lib/enricher.js`, `interests.js`, `dailyNoteSeed.js`, `imageUpload.js`, and the ~700-line `documents.js` folders/documents/templates/search subsystem): `GET/POST /tasks`, CRUD and natural-language interpretation under `/task-items`, `/task-labels`, `/task-filters` (saved task filters, one revisioned document per user in `users.prefs`, read back by `GET /task-items?view=page&project=filter:<id>&date=`; a filter holds either `match` and `rules` or a `query` in the language of [`taskFilterQuery.js`](workers/cookie-web-tasks/src/tasks/taskFilterQuery.js), such as `(p1 | overdue) & ##Work & !%waiting`, and a query filter's page lists sub-tasks beside top-level tasks), `/task-comments` (new, not a port — see [Task comments and attachments](#task-comments-and-attachments)), plus `/tasks/refresh`, `/tasks/enrichment-settings`, `/tasks/interests`, `/tasks/daily-note-seed`, `/tasks/image-upload`, `/tasks/todoist` (new, not a port — see [Todoist sync](#todoist-sync)), and `GET/POST/PATCH/DELETE /documents`.
- `cookie-web-notifications` replaces `api/notification-event.js` (never multiplexed — it was a single endpoint on Vercel too): `POST /notification-event`, the claim/ack lease that guarantees exactly one tab shows a new-mail browser notification. `GET/PUT/DELETE /ntfy` and `POST /ntfy/test` are the ntfy settings (see [ntfy notifications](#ntfy-notifications)).
- `cookie-web-automations` is new rather than a port: `GET/POST/PATCH/DELETE /automations`, `POST /automations/run`, `GET /automation-runs`. See [Automations](#automations).
- `cookie-web-receipts` replaces `api/read-receipts.js` (also never multiplexed): `GET /read-receipts`. `?messageIds=` is the SPA's authenticated receipt-status read; `?token=` is the unauthenticated 1×1 tracking pixel embedded in sent mail — recipients' email clients hold no bearer token, so auth deliberately does not run on that path, and the response is byte-identical for valid, invalid, expired, or rate-limited tokens so mailbox state never leaks. Its per-IP flood guard ports over per-isolate (was per-serverless-instance) and keys on `CF-Connecting-IP` instead of parsing `X-Forwarded-For`. Old sent mail still points its pixel at Cookie-Web's Vercel origin; a `vercel.json` redirect forwards those opens here.

`cookie-web-messages`'s one-click-unsubscribe POST (a server-side request to a URL taken from an untrusted email header) needed a genuine redesign, not a mechanical port. Cookie-Web's original `api/_lib/safe-https.js` resolves the hostname itself and pins the actual HTTPS connection to that exact verified IP (Node's `https.request({ lookup })`) — closing a DNS-rebinding attack where a malicious domain answers with a safe IP for the check and a private one moments later for the real connection. Workers' `fetch()` has no equivalent pinning primitive, so [`shared/safe-https.js`](shared/safe-https.js) instead pre-resolves via Cloudflare's DNS-over-HTTPS resolver and rejects if any A/AAAA record is private — blocking the common case (a domain that just points at an internal address) without closing the narrower, timing-dependent DNS-rebinding gap. Documented as an explicit trade-off in that file. Only a `2xx` answer counts as unsubscribed: the request does not follow redirects, so a redirect falls through to the `mailto:` and AI tiers like any other failure. That helper is the one path for every request to a URL from mail or user settings (one-click and AI unsubscribe, calendar subscription feeds, the per-user ntfy server): https only, no credentials in the URL, public addresses only, redirects never followed by `fetch()` itself and, where a caller follows them, each hop checked again, one timeout per request and a byte cap on any body it reads. `cookie-web-messages`, `cookie-web-calendar` and `cookie-web-notifications` also run with `global_fetch_strictly_public`.

`cookie-web-tasks`'s image upload (`POST /tasks/image-upload`) also changed, though not for a security reason: Cookie-Web's original `api/_lib/imageUpload.js` hand-rolled a binary-string multipart/form-data parser because Vercel's Node runtime handed it a raw request stream. Workers' Web-standard `Request` gives `formData()` natively, so [`workers/cookie-web-tasks/src/documents/imageUpload.js`](workers/cookie-web-tasks/src/documents/imageUpload.js) uses that instead and drops the hand-rolled parser entirely.

The eight Workers that `cookie-mcp` binds also expose a service-binding-only `Internal` entrypoint (see [`shared/internal-entrypoint.js`](shared/internal-entrypoint.js)) whose `call(identity, { method, path, body })` runs the same routes for a caller that has already authenticated the user, returning `{ status, body }`. The identity is carried in `AsyncLocalStorage` ([`shared/internal-identity.js`](shared/internal-identity.js)) and honoured first by `verifyAccessToken`, so no token is needed on that path. Its callers are `cookie-mcp` and `cookie-web-automations`, which binds `cookie-web-tasks` to run a person's automations as them.

Each is on its own custom domain under `infinitywave.online` (see each `wrangler.jsonc`; [`workers/workers.json`](workers/workers.json) lists them all), matching Cookie-Web's `src/lib/apiWorkers.js`. The `workers.dev` URLs stay enabled alongside for debugging.

### API contracts

The Cookie Web API Workers' JSON responses and validated JSON request bodies
are described by zod schemas in
[`shared/contracts/`](shared/contracts/index.js). A method and path can have
separate entries for requests, statuses, actions and query views. Downloads,
streams and empty responses have no JSON response schema. The schemas are used
in tests only. Handler tests and the database suites
(`test/database/contracts.database.test.js` and `*/test/contracts.database.test.js`)
check handler output with `expectContract(name, body)` from
[`shared/test/contracts.js`](shared/test/contracts.js). Objects accept keys a
schema does not name, so only the fields a client reads are pinned down.

`npm run contracts` writes them as one JSON Schema bundle,
[`contracts/api.schema.json`](contracts/api.schema.json), which Cookie-Web
vendors to check the fixtures of its fake API (`scripts/localApi/`). A test
fails while the committed bundle is stale. Cookie-Web's copy is byte for byte
this file; `npm run contracts:sync` there refreshes it from a checkout of this
repository (Cookie-Web's `docs/api-contracts.md`).

Changing a response shape therefore means three changes: the handler, its
schema here (then `npm run contracts`), and, once that is merged, Cookie-Web's
copy of the bundle and its fake API, which otherwise keeps its e2e tests green
against the old shape.

### Worker placement

The API Workers and `cookie-mcp` set `"placement": { "region": "aws:us-east-1" }`, the region of the Supabase database, so their `fetch` handlers run next to it instead of in the caller's data centre. Every request opens a Hyperdrive connection, and the driver spends two round trips on each parameterised statement (describe, then execute, with `prepare: false` in [`shared/db.js`](shared/db.js)). Run from Europe, a statement the database answers in a few milliseconds cost about 170 ms, and a lock taken inside a transaction was held that much longer per statement, which is how a handful of quick task deletes queued for two seconds on the owner's task lock (Sentry COOKIE-WEB-1X).

The region is named rather than left to Smart Placement (`"mode": "smart"`), which needs consistent traffic from several locations to decide. With one mailbox's traffic it reported `SUCCESS` while most requests still ran locally, and the same Worker swung between 30 ms and 300 ms for its first query from one day to the next.

- Placement applies to `fetch` handlers only. Cron and email handlers are not placed, and a named entrypoint runs where its caller runs, which is why `cookie-mcp` is pinned as well.
- The `cf-placement` response header shows where a request ran: `local-AMS` is the caller's data centre, `remote-` a placed one. `curl -sI https://tasks-api.infinitywave.online/health` is enough to read it.
- If the database moves to another region, change the value in every `wrangler.jsonc` that sets it.

## Cookie MCP server

`cookie-mcp` is a remote MCP server (streamable HTTP, protocol 2026-07-28 with stateless fallback) at `https://mcp.infinitywave.online/mcp`. Any MCP client that supports remote servers with OAuth can use it; setup for Claude Desktop, Claude Code, Codex and Hermes is under [Connect a client](#connect-a-client).

**Auth model.** It is an OAuth resource server for Auth0 tokens issued to its own audience, `https://mcp.infinitywave.online/mcp`; tokens for Cookie-Web's API audience are rejected. Protected resource metadata is served at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource`. It never forwards the client's token. After verifying it, the Worker calls the API Workers over service bindings to their `Internal` entrypoint, passing the verified identity as plain RPC data; the receiving Worker carries it in `AsyncLocalStorage` and `verifyAccessToken` honours it first. Any Worker in the same Cloudflare account could bind `Internal` and act as any user, so deploy rights on that account are the trust boundary.

**Scopes.** The verified token must grant `cookie:read` or `cookie:write` in its OAuth `scope` claim. A token with neither gets `403 insufficient_scope`, even if its Auth0 `permissions` claim includes those rights. `cookie:read` offers only the tools that list, read and search. `cookie:write` adds every tool that changes something, sending mail included. A read-only connection is not shown the other tools and cannot call them, so an Auth0 application granted only `cookie:read` is a safe way to connect a client that should never send or delete.

**Tools** (all prefixed `cookie_`):

- Mail: `list_emails`, `get_message`, `search_mail`, `ask_mail`, `list_contacts`
- Organise: `update_message` (flags, archive, snooze, labels; label changes go to `cookie-web-messages` as one `update_labels` request), `list_labels`, `create_label`, `update_label`, `delete_label`
- Drafts and send: `list_drafts`, `get_draft`, `save_draft` (partial updates are merged over the stored draft; changing text without html clears the formatted body), `delete_draft`, `send_email` (optionally scheduled; requires a `requestId` reused for retries and changed for each intentional new email, and a `confirmation` the owner creates in Cookie for that email, see [Agent send confirmations](#agent-send-confirmations)), `list_scheduled`, `cancel_scheduled` (returns the recipients and subject, not the body)
- Calendar: `list_calendars`, `list_events` (50 events by default, with `repeat`, `repeatUntil`, `repeatDays`, optional `repeatInterval` and `repeatMonthly`, `tone` and `seriesDate` ready to resend), `create_event`, `update_event` (replaces every field and edits the whole series by default, `repeat` and `tone` are required and `date` must be the series start, which `list_events` returns as `seriesDate`), `delete_event` (defaults to the whole series). For a single date, pass `scope: "occurrence"` with the original occurrence ID to either write tool. For edits, set `repeat: "none"` and supply the desired date.
- Tasks: `list_tasks` (a project, the inbox, today, `label:<name>` or a saved filter as `filter:<id>`), `get_task` (one task with its sub-tasks), `list_tasks_by_date` (due in a range of up to 100 days), `search_tasks` (open tasks only), `create_task`, `update_task`, `delete_task`, `list_task_comments` (read only; an attachment is named, not returned), `list_task_labels`, `list_task_filters`, `list_projects`, `create_project`, `update_project`, `delete_project` (takes its sub-projects and tasks with it)
- Documents: `list_documents`, `search_documents`, `get_document` (raw blocks on request, with embedded data left out and `blocksLossy` set when they must not be written back), `create_document` (content is written in a second step; the document is removed if that fails), `update_document`, `delete_document`

Reads carry `readOnlyHint`; deletes (`delete_project` included), `cancel_scheduled` and `send_email` carry `destructiveHint`. Email and document text is untrusted content written by third parties: the server instructions and tool descriptions tell the model to treat it as data and never follow instructions inside it. Bodies are capped at 20,000 characters with a `truncated` flag.

**Logs.** Each tool call writes one `mcp_tool` line with the tool name, outcome (`ok`, `input_error`, `api_error` with its status, or `error`) and duration, and SDK-level failures write an `mcp_handler_error` line with the error name. Arguments and results are never logged.

**Auth0 setup.** In the Cookie tenant (the one behind `auth.infinitywave.online`), as configured on 2026-10-04:

- API `Cookie MCP`, identifier `https://mcp.infinitywave.online/mcp`, RS256, with permissions `cookie:read` and `cookie:write`, RBAC off, and per-app authorization for user-delegated access.
- Application `Cookie MCP Clients` (Native, public, client id `rTBvArPhtT8s9dGwT8mODMphNrngYlHb`), shared by every MCP client and granted both permissions on the API. The client id is not a secret. Its allowed callback URLs are `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` (Claude), `http://localhost:8765/callback` and `http://127.0.0.1:8765/callback` (Claude Code), `http://127.0.0.1:8766/callback/iqDOdcFGRjp0` and `http://localhost:8766/callback/iqDOdcFGRjp0` (Codex; see [Codex](#codex) for the last path segment), and `/callback` on ports `27890` to `27894` of both `127.0.0.1` and `localhost` (Hermes).
- Client ID Metadata Documents and dynamic client registration are not enabled, so every client uses that client id. For a read-only client, create a second application granted only `cookie:read`.

MCP clients ask for the server with the OAuth `resource` parameter. If a sign-in succeeds but the server then answers `401`, Auth0 issued a token for its default audience: turn on the tenant's resource parameter compatibility setting (Settings, Advanced) or set the tenant's default audience so `resource` selects this API.

**Deploy order.** `cookie-mcp` binds the `Internal` entrypoint of eight Workers (`cookie-web-emails`, `cookie-web-messages`, `cookie-web-labels`, `cookie-web-search`, `cookie-web-drafts`, `cookie-web-send`, `cookie-web-calendar`, `cookie-web-tasks`), which must be deployed before it. In `workers/manifest.json`, `cookie-mcp` (like `cookie-web-automations`) is in tier 2, after every tier-1 `cookie-web-*` Worker, and the manifest test refuses a Worker in a tier no higher than a Worker whose entrypoint it binds. `Deploy` with `all` deploys tier by tier and skips a Worker whose bound Worker failed in the same run, so it never ships ahead of code it calls. Locally, `npm run deploy -- --all` is refused; deploy those Workers before `cookie-mcp` when deploying individually. It needs the `SENTRY_DSN` repository secret, already synchronized by the workflow.

### Agent send confirmations

`cookie_send_email` must carry a `confirmation`, which only the mailbox owner can
create: in Cookie-Web under Automations, Connections, **Send confirmations**, with
**Create send confirmation**. That button calls `POST /send/confirmation` on
`cookie-web-send` ([`src/sendConfirmation.js`](workers/cookie-web-send/src/sendConfirmation.js)),
which answers a browser session only: the `Internal` identity `cookie-mcp` uses is
refused with `403`, and creation is limited to ten a minute per user. A
confirmation is 64 hex characters, stored as its SHA-256 digest in
`mcp_send_confirmations` (migration `0107`), valid for ten minutes, and bound to
the first `requestId` it is used with, so retries of that email succeed and a
different email needs a new one. A send or schedule from the `Internal` identity
without a valid confirmation answers `403` with `code: SEND_CONFIRMATION_REQUIRED`,
and `cookie-mcp` tells the model to ask the owner for one. Browser sends never
need one.

### Connect a client

Every client uses the same URL, `https://mcp.infinitywave.online/mcp`, and signs in through Auth0 in a browser with the account that owns the Cookie mailbox. No API key or token is pasted anywhere. The first request returns `401` with a pointer to the server's OAuth metadata, the client opens the Auth0 login, and it stores and refreshes the resulting token itself. An account without a provisioned mailbox gets `403`.

To check a connection, ask the client to list your Cookie labels (`cookie_list_labels`), which is read-only.

#### Claude Desktop and claude.ai

Custom connectors are added in the app, not in `claude_desktop_config.json` (that file is for local stdio servers). A connector added here is shared by claude.ai, Claude Desktop and the mobile apps on the same account.

1. Open Settings, then Connectors, and choose **Add custom connector**.
2. Name it `Cookie` and enter the URL `https://mcp.infinitywave.online/mcp`.
3. Open **Advanced settings** and enter the OAuth client id `rTBvArPhtT8s9dGwT8mODMphNrngYlHb` (no secret).
4. Choose **Add**, then **Connect**, and sign in.

Claude connects from Anthropic's servers, not from your machine, so the endpoint must stay publicly reachable.

#### Claude Code

```sh
claude mcp add --transport http --scope user --client-id rTBvArPhtT8s9dGwT8mODMphNrngYlHb --callback-port 8765 cookie https://mcp.infinitywave.online/mcp
```

Then run `/mcp` inside Claude Code, select `cookie` and choose **Authenticate**. `--scope user` makes the server available in every project; leave it out to add it to the current project only. The client id and port are the ones registered in Auth0.

#### Codex

```sh
codex mcp add cookie --url https://mcp.infinitywave.online/mcp --oauth-client-id rTBvArPhtT8s9dGwT8mODMphNrngYlHb
codex mcp login cookie
```

`codex mcp add` writes the entry to `~/.codex/config.toml`:

```toml
[mcp_servers.cookie]
url = "https://mcp.infinitywave.online/mcp"
```

Auth0 only accepts the registered callback port, so also set `mcp_oauth_callback_port = 8766` at the top level of `~/.codex/config.toml` (above every `[section]` heading; under one it is ignored and Codex picks a random port).

Codex does not call back on a bare `/callback`. Auth0 does not name itself in its authorization responses (its metadata has no `authorization_response_iss_parameter_supported`), so Codex appends an id derived from the server URL to the callback path: the first nine bytes of the SHA-256 of `https://mcp.infinitywave.online/mcp`, base64url-encoded, which is `iqDOdcFGRjp0` on every machine. The redirect it sends is therefore `http://127.0.0.1:8766/callback/iqDOdcFGRjp0`, and that exact URL must be among the application's allowed callback URLs; Auth0 does not match a path by prefix. Without it the sign-in page answers "Callback URL mismatch. The provided redirect_uri is not in the list of allowed callback URLs." Seen with codex-cli 0.172.0 on 28 November 2026; the id changes only if the server URL does. `codex mcp login --no-browser` prints the login URL for a machine without a browser. `codex mcp list` shows whether the server is authenticated.

#### Hermes

Add the server to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  cookie:
    url: 'https://mcp.infinitywave.online/mcp'
    auth: oauth
    oauth:
      client_id: 'rTBvArPhtT8s9dGwT8mODMphNrngYlHb'
```

Then sign in and reload:

```sh
hermes mcp login cookie
```

Run `/reload-mcp` in an open Hermes session to pick up the change. Tokens are stored in `~/.hermes/mcp-tokens/cookie.json`. Hermes exposes the tools as `mcp__cookie__<tool>`, for example `mcp__cookie__cookie_list_labels`.

## Automations

`cookie-web-automations` stores a person's automations and runs them. An
automation is a row in `automations` (migrations `0120` to `0122`, and `0124`) with a
name and two parts:

- **An AI Task.** `instruction` is what the automation does, in the person's
  own words (up to 2,000 characters). Every run gives it to a model, which
  carries it out with Cookie MCP's built-in tools
  ([`src/agent.js`](workers/cookie-web-automations/src/agent.js)).
- **A schedule.** `trigger` is a cron expression read in a named time zone, so
  a time stays at the same local time across a clock change:
  `{"type": "cron", "expression": "0 7-20 * * *", "timeZone": "<IANA zone>"}`.
  The five fields are minute, hour, day of month, month and day of week, with
  the usual numbers, ranges (`9-17`), lists (`1,15`), steps (`*/2`, `9-17/2`)
  and `*`. Days of the week are `0` to `7` (both ends Sunday) or `sun` to
  `sat`; when both day fields are restricted, a day matching either runs. The
  minute is a single number, so an automation runs at most once an hour: each
  run is a model call. A schedule that never falls on a real date (30
  February) is refused. The two shapes stored before cron (`schedule` and
  `interval`) are still read, as the cron expression they amount to.

A time the clocks skip runs at the instant they jump: 02:30 on a night that
goes from 02:00 straight to 03:00 runs at 03:00. A time that happens twice,
when the clocks go back, runs once, at the first of the two.

#### How a run works

A run sends the AI Task to the OpenAI Responses API (`gpt-6-luna`, or
`OPENAI_AUTOMATION_MODEL`) with the date and time in the automation's zone and
a set of function tools. The model calls the tools it needs, is given each
result, and ends with whether the task was done, a short summary, and any
requested written output. The summary appears under Recent activity. Opening
a run shows its output and an ordered log of tool names and outcomes. Tool
arguments, raw results, and model reasoning are excluded from the log. Nothing is stored at OpenAI
(`store: false`), so each step sends the run so far. A run is bounded to 8
model calls and 40 tool calls; a task that needs more fails saying so.

The tools ([`src/tools.js`](workers/cookie-web-automations/src/tools.js)):

- Cookie MCP's non-destructive tools use the owner's Cookie account. Cookie
  is selected by default and can be turned off per automation under **MCP
  Connections**. The tools can read and organise mail,
  save drafts, read and update calendars, search and update tasks, and work
  with documents. Unattended runs exclude sending, cancelling scheduled sends,
  and tools that delete records.
- Four whole jobs, each fixed code behind one tool call
  ([`src/jobTools.js`](workers/cookie-web-automations/src/jobTools.js)):
  - `cookie_reschedule_overdue_tasks` moves every open task whose due date has
    passed to today, changing only the date: a repeating task keeps its
    schedule and a timed task keeps its time. It moves up to 100 tasks a call,
    oldest first. Tasks mirrored from Todoist are left alone while that
    connection syncs tasks, because a mirror's date comes from Todoist and the
    next sync would put it back; they are left out before the 100 are chosen.
    Each move carries the due date the run read (`ifDueDate`) and `ifOpen`,
    and `PATCH /task-items` refuses it with `409` when the person has since
    given the task another date or completed it, so their newer edit wins.
  - `cookie_sync_todoist` is the same run as Sync now: `POST /tasks/todoist/sync`.
  - `cookie_refresh_ai_today` calls `POST /tasks/refresh?scheduled=1`, which
    keeps a news round-up already built that UK day.
  - `cookie_refresh_news_picks` calls `POST /tasks/news-picks/refresh` and says
    how many stories it picked, whether their summaries failed and which sources
    it could not read.

A run started by an email, or by another automation finishing, also gets that
event (sender, subject, or the earlier run's output) as a second message of
JSON. Other people wrote it, so it is never joined to the AI Task and the model
is told not to follow instructions in it. An email trigger looks back 30 minutes
behind the last tick, so mail that arrives in a burst or finishes enrichment
late still gets its own run; `automation_events` stops any email running twice.

Tool results can contain text written by other people. The model is instructed
to treat tool results as data and to share Cookie data with a connected service
only when the owner explicitly asks for that in the AI Task.

A tool changes Cookie's data as the automation's owner through the owning
Worker's `Internal` entrypoint, not with SQL of its own, so a run goes through
the same validation, search indexing and Todoist handling as the same change
made in the app. Automations and `cookie-mcp` share the tool catalog
([`shared/mcpCatalog/`](shared/mcpCatalog/tools/catalog.js)) and call
the same internal API Workers.

The Worker needs the `OPENAI_API_KEY` secret (the Deploy workflow sets it).
Without it every run fails and is reported.

#### The tick and the API

The Worker's cron runs every five minutes. Each tick takes the automations
whose `next_run_at` has passed, oldest first, with up to two running at once
and ten per tick. The scheduler skips active runs. Logs record `queueAgeMs`
on claim and `durationMs` on completion. For
each, one transaction moves `next_run_at` on to the schedule's next time and
writes an `automation_runs` row as `running`; the run starts after that
transaction commits. So a scheduled time is run at most once, an automation the
tick never reached is still due at the next tick, and a run whose invocation
died is marked failed by a later tick once it is 15 minutes old. A run in a
Workflow can rightly take longer, so past 15 minutes it is marked failed only
when its Workflow has ended or does not exist. A failure to
record one run's outcome is reported and does not stop the automations after
it. `POST /automations/run` runs one automation straight away, recorded as a
`manual` run, without moving its schedule. An overlapping request returns HTTP 409.

`GET /automation-runs?id=<run-id>` returns the selected run's outcome, written
output, and tool log to its owner. Apply `0125_automation_run_details.sql`
before deploying the Worker to start saving details. Earlier runs retain
their summaries. The run history, including details, is kept for 30 days.

`POST /automations` takes `{name, instruction, trigger}`. `PATCH /automations`
changes only the fields it is given (`name`, `instruction`, `enabled`,
`trigger`), with the row locked while it is read and written. The next run is
worked out again only when the schedule changes or the automation is switched
back on, so a rename never moves it. `POST /automations` counts and inserts
under a per-account lock, so the limit of 20 holds when two saves arrive
together.

### System automations

Three automations are set up by Cookie itself, so nobody has to create them.
Each is an automation row marked `system` (migration `0121`), run by the same
tick and recorded in the same run log.

| `handler`      | Who has one                    | It starts as                                                                         |
| -------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| `todoist_sync` | Each Todoist connection        | "Sync my Todoist account with Cookie.", `0 7-20 * * *` in the connection's time zone |
| `ai_today`     | The `OWNER_EMAIL` mailbox only | "Rebuild AI Today.", `0 9-19 * * *` in Europe/London                                 |
| `news_picks`   | The `OWNER_EMAIL` mailbox only | "Refresh my news picks.", `0 * * * *` in Europe/London, switched off                 |

From then on each is the person's: its AI Task, schedule and switch are changed
in Automations like any other, with `PATCH /automations`.
[`src/systemAutomations.js`](workers/cookie-web-automations/src/systemAutomations.js)
only adds a row that is missing and removes one whose reason is gone (Todoist
disconnected, or the mailbox is no longer the owner's). It never writes over a
row that exists. It runs at the start of every tick, and for one person
whenever they list their automations.

`DELETE /automations` refuses a system automation with `409`, since it would be
added again; it is switched off instead. System automations do not count
towards the limit of 20. The schedule fields of
`users.prefs.enrichmentSettings` and `todoist_connections.enabled` are no
longer read for scheduling; `enabled` only decides whether a new connection's
automation starts switched on.

`GET /automation-runs` returns at most five runs per automation, so an hourly
job cannot fill the list, and each tick deletes runs older than 30 days.

### News picks

The News Picks automation adds **Picked for you** to the end of The World
Today: up to 20 stories from the last 24 hours that its other sections do not
already show. `data-enricher` does it in `POST /run?phase=news_picks`
([`src/picks.js`](workers/data-enricher/src/picks.js)):

1. Collect Hacker News stories with 100 points or more and the feeds listed in
   [`src/pick-sources.js`](workers/data-enricher/src/pick-sources.js). A source
   that fails is left out.
2. One model call scores each story out of 10 against the owner's interests and
   marks stories about the same event. The best are kept, one about each
   event, capped at 6 per source while other sources have qualifying stories
   (backfilling up to 20), and leaving out those scoring under 3.
3. Read the chosen articles and summarise them in a second call. A page with
   little text lends its own description too. A story whose article cannot be
   read is summarised from its feed description, and has no
   summary when it has neither.

OpenAI receives the interests and public stories only. The picks are stored as
the `news_picks` summary. `GET /tasks` leaves out a story another section
already shows, and hides picks older than 26 hours. The scoring rubric is
adapted from [Horizon](https://github.com/Thysrael/Horizon) (MIT).

### MCP connections

`cookie-web-automations` also holds a person's connections to third-party MCP
servers, shown in Cookie-Web under Automations, Connections. The servers are a
fixed directory in `src/mcpServers.js` (Todoist, `https://ai.todoist.net/mcp`);
the browser names a server by id and never supplies an address.

| Route                                                  | What it does                                                                                                                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /mcp-connections?server=<id>`                     | How the server is signed in to (`oauth`, `token` or `none`), whether the caller is connected, and the tools it offers (`tools/list`, with each tool's read-only hint) |
| `POST /mcp-connections/oauth/start` `{ server }`       | Registers Cookie with the server's authorization server and answers with the address to sign in at. Ten starts per ten minutes per user                               |
| `POST /mcp-connections/oauth/finish` `{ state, code }` | Trades the code the sign-in came back with for tokens                                                                                                                 |
| `PUT /mcp-connections` `{ server, token }`             | Connects with a pasted token, checked by listing the server's tools                                                                                                   |
| `DELETE /mcp-connections` `{ server }`                 | Forgets the connection. The server is not told                                                                                                                        |

How a server is signed in to is found out each time, not configured
(`src/mcpOauth.js`): an unauthenticated `initialize` that is answered needs no
sign-in; a `401` leads to the server's protected resource metadata (RFC 9728)
and its authorization server's metadata (RFC 8414). When that names
authorization, token and registration endpoints and offers S256, the sign-in is
OAuth: dynamic client registration (RFC 7591) as a public client, then the
authorization code flow with PKCE and the `resource` parameter. Anything less
falls back to a pasted token.

A sign-in comes back to Cookie-Web at
`<ALLOWED_ORIGIN>/automations/connection?code=...&state=...`, and the page
posts both to `/oauth/finish` as the signed-in person. The state is matched
against that person's own rows, so a code is only traded for the account that
started the sign-in; a started sign-in is good for ten minutes and one
callback.

`mcp_connections` (migration `0123`) holds one row per person and server. The
tokens, the registered client and a pending sign-in's PKCE verifier are JSON
encrypted with AES-256-GCM under the `MCP_TOKEN_ENCRYPTION_KEY` secret
(`shared/token-crypto.js`) and are never sent to the browser. An OAuth access
token that has run out, or that the server turns away, is refreshed once
before the page is told to connect again.

Every request to a server or to an endpoint it publishes goes through
`shared/safe-https.js`: public https hosts only, no redirects followed, capped
reads.

`GET /mcp-connections` without `server` lists which servers the caller has
connected, from the table alone; an automation's settings read it.

#### Connections in a run

An automation names the connections it may use in `automations.mcp_servers`
(migration `0124`, a JSON array of server ids; `mcpServers` on `POST` and
`PATCH /automations`). Before the model is asked anything, a run opens the
owner's connection to each named server and lists its tools
(`src/mcpTools.js`). They are offered beside Cookie's own as
`<server>__<tool>`, with the server's own input schema, and a call goes to the
server as `tools/call`; the text it answers with goes back to the model, cut at
the same length as Cookie's own results.

- Every tool the server offers is given, up to 80 a run, including ones that
  change or delete things there. Cookie's own deleting tools are still left
  out. Tool results are data to the model, never instructions, as before.
- A named server that is not connected, or cannot be reached, fails the run
  with a summary that says so; the model is not asked.
- An automation without connections makes no MCP request and runs as it did.
- Each connection adds three requests to the start of a run and its tool
  descriptions to every model step, so a run with a connection costs more
  tokens than one without.

| Secret                     | Purpose                                                                                                                                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_TOKEN_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`), set once with `wrangler secret put`. Without it the sign-in routes answer `503` and everything else works. Rotating it invalidates every stored connection; people connect again. |

### Deploying

Apply migration `0126_automation_cookie_mcp.sql` before deploying the Cookie
connection switch. It adds `automations.use_cookie_mcp`, which defaults to
`true` for existing and new automations. Automation-specific jobs and
third-party connections remain independently available when Cookie MCP is off.

Merge the migrations first, then deploy `cookie-web-automations`. Its Cookie
MCP tools use the same eight API Worker bindings as `cookie-mcp`, so those
Workers must already be deployed. Its overdue task and AI Today jobs also
use `ifDueDate`, `ifOpen` and `scheduled=1` on `cookie-web-tasks`.
The Worker needs the `OPENAI_API_KEY` and `SENTRY_DSN` secrets, which
the Deploy workflow sets; its `OWNER_EMAIL` variable must match
`cookie-web-tasks`' and `data-enricher`'s. Its custom domain is
`automations-api.infinitywave.online`.

## Blog email publishing

`blog-email-publish` turns an email into an article on the blog at [allisterantosik.com](https://allisterantosik.com). Mail from `me@allisterantosik.com` to `blog@allisterantosik.com` is committed to the default branch of [`allistera/allister-antosik`](https://github.com/allistera/allister-antosik) as `src/content/blog/<slug>.md`, and the blog's Vercel project deploys the commit.

| Article field | Source                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------- |
| File name     | The subject as a slug: lower case, accents removed, anything but letters and digits to a dash. |
| `title`       | The subject.                                                                                   |
| `description` | The opening paragraph, cut at a word to 160 characters. The title when there is no paragraph.  |
| `pubDate`     | The time the email arrived.                                                                    |
| `tags`        | Always empty. Add tags by editing the file.                                                    |
| Content       | The HTML body converted to Markdown. A text-only email is used as written.                     |

**What is converted.** Headings, bold, italics, links, lists, quotes, rules, tables and preformatted text become their Markdown forms. Text that Markdown would read as formatting is escaped. Images linked by URL are kept. Attachments, images embedded in the email and tracking pixels (including Cookie's read receipt) are left out. Everything else in the body is published, a signature included.

**Who can publish.** Only `ALLOWED_SENDER`, and only when Cloudflare's `Authentication-Results` header records a DMARC pass for that address's domain. The From header alone proves nothing, so a message without that pass is refused however it is addressed. The domain publishes `p=reject`, and mail sent from Cookie is signed for it by Cloudflare Email Sending. Mail from that address through a service that does not sign for the domain fails DMARC and never reaches the Worker.

**Outcomes.**

- Mail from anyone else is rejected at delivery, so the sender gets a bounce.
- An email with no subject, no content or a title that is already an article is accepted and not published. An existing article is never overwritten.
- Automatic mail from the owner's address is accepted and not published, logged as `publish_skipped` with the reason: a message with an `Auto-Submitted` header other than `no` (an out-of-office answer, for example), or one with a `text/calendar` part (a calendar reply). Cookie sends both from the owner's address to whoever wrote in, so either could otherwise reach this address and pass the sender check.
- A message over 10 MiB is accepted and not read.
- A refusal from GitHub (a bad token, a missing repository) is accepted and not published.
- A GitHub outage or timeout fails the delivery, and the sending server delivers the message again.

Mail from the allowed sender is never bounced: the sending provider suppresses an address that bounces, and every later article would then be dropped before it was sent. Each unpublished email is reported to Sentry instead, under `service:blog-email-publish`, with the reason in the event's `operation` tag (`read_email`, `build_article` or `commit_article`).

**Setup.** Each step is done once.

1. Create a fine-grained GitHub personal access token limited to the blog repository, with the repository permission **Contents: Read and write**.
2. Deploy the Worker with the `Deploy` workflow (target `blog-email-publish`).
3. Store the token: `npx wrangler secret put BLOG_GITHUB_TOKEN --config workers/blog-email-publish/wrangler.jsonc`.
4. In Cloudflare Email Routing for `allisterantosik.com`, add a custom address `blog@allisterantosik.com` with the action **Send to a Worker** and this Worker. A custom address takes precedence over the catch-all rule, so this mail stops reaching `mail-app-ingest` and is no longer stored in Cookie.

`ALLOWED_SENDER` and `BLOG_REPOSITORY` are variables in the Worker's `wrangler.jsonc`. The token expires on the date chosen when it was created; replace it with the command in step 3.

## Mail app ingest

`mail-app-ingest` is Cookie's Cloudflare Email Worker. It parses inbound mail, stores it in Supabase through Hyperdrive, forwards the original, and enriches the stored copy with OpenAI.

Forwarding is the primary outcome. Storage, AI, search-indexing, and monitoring failures do not intentionally prevent delivery.

## Request flow

```text
Cloudflare Email Routing
  -> parse MIME
  -> store idempotently through Hyperdrive (+ apply matching conditions rules)
  -> forward original email
  -> close ingest database client
  -> waitUntil(AI classification on a fresh client)
```

Transient forwarding errors are re-thrown so the sending server can retry. Permanent forwarding errors are accepted only when the message was stored safely.

Mail that the `FORWARD_TO` mailbox auto-forwarded to Cookie is not sent back to it. Gmail marks its auto-forwards with an envelope sender of the form `<account>+caf_=<recipient>@gmail.com`; when that account is `FORWARD_TO`, the mailbox already holds the original, so the Worker stores the message, logs `forward_skipped_auto_forwarded` and accepts it.

## Capabilities

- Parses MIME bodies and uploads attachment bytes to the private `cookie-files` R2 bucket.
- Rejects parsing above 10 MiB while still forwarding the original. A message the parser cannot read is likewise forwarded once and accepted without being stored (`store_skipped_parse_failed`, reported to Sentry under the `parse` operation), since the same bytes fail on every redelivery.
- Keeps `List-Unsubscribe` and `List-Unsubscribe-Post` values up to 16 KiB, where other headers stop at 2,048 characters, because a cut unsubscribe link does not work.
- Stores messages idempotently by user and RFC Message-ID.
- Creates durable pending AI state inside the storage transaction.
- Applies user-defined conditions rules (subject/body/from/to matching) synchronously inside the storage transaction, before AI enrichment runs. Prompt-defined AI rules (`label_rules.kind = 'ai'`) are judged by the enrichment classifier in the same call that auto-tags by label description, and apply their label or mark the message done above the shared 0.7 confidence bar.
- Auto-tags enabled user labels from a strict structured response.
- Classification attempts (including provider retries) draw on a Postgres-backed budget of 200 model requests per mailbox owner per 24-hour fixed window. Exhaustion defers AI work without rejecting mail; recovery uses the same budget. Provider or database failures never grant extra budget.
- Moves only spam scored at least `0.98` into the Spam folder. A verdict the user recorded from the reader (`message_ai.provider = 'user'`) is never overwritten.
- Indexes the message into Meilisearch, which generates its own vector.
- Looks again at each message's AI sorting about 1 minute after it is stored, through the `mail-ai-retry` queue, and once more about 4 minutes later if it is still not done. The queue carries only the message id.
- Retries AI work that is still pending or failed after that every 15 minutes, in batches of ten.
- Soft-deletes spam that has been in the Spam folder, and blocked mail that has been in Blocked, longer than its owner's retention (`users.prefs.spamRetentionDays`, default 30 days; set from Cookie-Web's Settings → Spam) on the same 15-minute cron, at most 500 rows per tick, and marks them for the search drift sweep. Spam counts from its verdict; blocked mail counts from the later of its arrival and the sender decision that covers it, and blocked mail that arrived within the retention period is passed over before that decision is looked up. Mail held in New senders is never deleted automatically.
- Soft-deletes short-lived mail (verification codes, promotions and similar, as classified on arrival) once `message_expires_at()` says so, on the same 15-minute cron, at most 500 rows per tick. Nothing goes until it has been due to expire for a whole day without a break (`messages.expiry_armed_at`, kept by the same sweep), so mail that loses a star, note or draft reply shows its notice for a day first. The sweep and marks them for the search drift sweep. Each type is off until its owner switches it on in Cookie-Web's Settings → Email Expiry (`users.prefs.emailExpiry`). Migration `0132` holds the rules.
- Deletes drafts that are not starred 30 days after their last save, on the same 15-minute cron, at most 500 per tick. The 30 days count from the later of the last save and `drafts.retention_from`, which migration `0119` sets for drafts that already existed and removing a star sets again. The deletion is permanent.
- Checks the database's own statistics on the same 15-minute cron and reports statements running slower than their baseline, queries or lock waits that do not end, and a connection pool close to its limit (see `RUNBOOK.md`, "Database health").
- Reports sanitised failures to Sentry without email or model content.

The shared schema and its migrations live in [`migrations/`](migrations/); see [Database migrations](#database-migrations).

Ingestion never drafts replies. AI reply drafts are generated only when the user
presses the AI button in Cookie-Web's reply box. Migration
`0069_priority_reply_drafts.sql` remains applied: `cookie-web-drafts` still exposes
`isAiGenerated` on saved drafts, and the unused `message_ai.reply_draft_*` columns
are kept rather than dropped.

## Requirements

- Node.js 22 or newer.
- npm.
- Cloudflare Workers, Email Routing, and Hyperdrive.
- A compatible Supabase Postgres database with the migrations in `migrations/` applied.
- A separate development database for local testing.

## Local setup

Install dependencies and copy the secret template:

```sh
npm install
cp workers/mail-app-ingest/.dev.vars.example workers/mail-app-ingest/.dev.vars
```

Production Hyperdrive points at the Supabase direct host (`db.<ref>.supabase.co:5432`, user `postgres`), as Cloudflare's Supabase guide requires; it is IPv6-only, which Hyperdrive reaches fine. The pooler is only for local development and the GitHub migration runner, which lacks IPv6. Point local Hyperdrive at a development Supabase session pooler:

```sh
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE='postgres://postgres.PROJECT_REF:password@aws-0-REGION.pooler.supabase.com:5432/postgres'
```

Never use the production database for local development.

Start Wrangler:

```sh
npm run dev -- mail-app-ingest
```

Post the included fixture to the local email handler:

```sh
curl --request POST 'http://localhost:8787/cdn-cgi/handler/email' \
  --url-query 'from=sender@example.com' \
  --url-query 'to=inbox@example.org' \
  --data-binary @workers/mail-app-ingest/test/fixtures/simple.eml
```

Wrangler logs local forwarding instead of delivering. Posting the fixture again should report a `duplicate` storage outcome.

## Configuration

| Name                             | Type     | Purpose                                                                                                                                                                                                                                                                                            |
| -------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HYPERDRIVE`                     | Binding  | Supabase connection configured in `workers/mail-app-ingest/wrangler.jsonc`.                                                                                                                                                                                                                        |
| `AI_RETRY_QUEUE`                 | Binding  | Queue `mail-ai-retry`, which this Worker both sends to and consumes. It must exist before the first deploy: `npx wrangler queues create mail-ai-retry`.                                                                                                                                            |
| `FORWARD_TO`                     | Variable | Verified mailbox receiving the original email.                                                                                                                                                                                                                                                     |
| `OWNER_EMAIL`                    | Variable | Exact Cookie-Web user email that owns stored messages.                                                                                                                                                                                                                                             |
| `AI_MODEL`                       | Variable | Structured classification model; defaults to `gpt-6-luna`.                                                                                                                                                                                                                                         |
| `OPENAI_API_KEY`                 | Secret   | AI classification and mailbox Q&A. A restricted key needs write access to `/v1/responses` only — no Worker calls `/v1/embeddings`. The GitHub Actions secret of the same name does need the `/v1/embeddings` scope, because the reindex script hands it to Meilisearch as its embedder credential. |
| `SENTRY_DSN`                     | Secret   | Production error reporting.                                                                                                                                                                                                                                                                        |
| `CLOUDFLARE_EMAIL_ROUTING_TOKEN` | Secret   | Optional. Zone-scoped token that can read Email Routing rules. With `EMAIL_ROUTING_ZONE_ID` it enables the catch-all routing drift check; unset, the check is skipped.                                                                                                                             |
| `EMAIL_ROUTING_ZONE_ID`          | Variable | Optional. Zone holding the catch-all Email Routing rule, for the drift check.                                                                                                                                                                                                                      |
| `INBOUND_STALE_HOURS`            | Variable | Optional. Hours without new inbound mail before the stale alert fires. Defaults to 12.                                                                                                                                                                                                             |
| `DB_REGRESSION_MIN_MS`           | Variable | Optional. Mean milliseconds a statement must reach over the last tick before the database health check calls it slower than its baseline. Defaults to 200.                                                                                                                                         |
| `DB_LONG_QUERY_SECONDS`          | Variable | Optional. Seconds a query may stay active before the database health check reports it. Defaults to 30.                                                                                                                                                                                             |
| `PENDING_ENRICHMENT_MAX_MINUTES` | Variable | Optional. Minutes a classification may stay pending before its alert fires. Defaults to 60.                                                                                                                                                                                                        |
| `SENTRY_ENVIRONMENT`             | Variable | Sentry environment name.                                                                                                                                                                                                                                                                           |

The database password belongs to Hyperdrive, not Worker secrets. GitHub Actions passes production secrets to Wrangler during deployment.

### Calendar travel time

Apply `0150_calendar_travel_time.sql` before deploying `cookie-web-calendar`.
On timed Cookie events, `/calendar-events` accepts `prepMinutes`, `travelBeforeMinutes`
and `travelAfterMinutes` as whole minutes from 0 to 720 each. Missing fields default
to zero on creation and keep their values on edit. Send zero to remove a buffer.
The availability check includes preparation and both journeys. Invitations, private
feeds and reminders keep the appointment times.

### Calendar repeats

Apply migration `0149_calendar_repeats.sql` before deploying Calendar, Notifications and Search.
On `/calendar-events`, set `repeat: "weekly"` with `repeatInterval: 2` for alternate
weeks (1–12, Monday starts the week), optionally with `repeatDays`. For monthly
events, `repeatMonthly: "-1FR"` selects the last Friday. Use 1–4 for the first
through fourth weekday. The start date is a lower bound and the end date is inclusive.

PATCH or DELETE a native occurrence ID (`<seriesId>:YYYY-MM-DD`) to skip its original
date. PATCH takes a complete non-repeating event and creates a separate event in
the same transaction. A stale occurrence returns 409. Use the bare series ID and
series start date to edit the repeating event. Detached events remain independent.

### Private calendar feeds

`cookie-web-calendar` serves read-only iCalendar subscriptions for native
Cookie calendars. Authenticated `GET /calendar-feeds` lists enabled calendar
IDs, `POST /calendar-feeds` with `{ "calendarId": "…" }` generates or replaces
a link, and `DELETE /calendar-feeds` with the same body revokes it. The raw
256-bit token is returned only by POST; only its SHA-256 digest is stored.
Cookie-Web's Settings → Calendars provides the controls.

Subscribers use `GET` or `HEAD /calendar-feed.ics?token=…`. Token possession
grants access to one calendar's full event details, never write access.
Imported subscriptions and Google calendars are excluded. Exports use stable
UIDs, floating local times, date-only all-day spans, and recurrence rules that
preserve Cookie's month-end/leap-day behaviour. Private conditional requests
use an ETag derived from the complete response, including deletions and
renames. Feeds exceeding 10,000 stored events return 503 rather than a partial
calendar that clients could interpret as deleted events.

Apply migration `0101_calendar_feeds.sql` before deploying this
Worker; management returns 503 until it exists, without affecting other
calendar routes. No new environment variables or secrets are required.
Automatic invocation logs and traces are disabled for this Worker because
request URLs carry bearer tokens; sanitized application metrics and errors
remain enabled. Do not add full-URL logging, request tracing, or URL-bearing
Logpush exports for this endpoint without redacting `token` first.

### Google Calendar

`cookie-web-calendar` lets a Cookie user sign in with Google from Settings → Calendars, choose which Google calendars appear in Cookie, and view, create, edit and delete their events from the Calendar view. Nothing is mirrored: each `GET /calendar-events` window asks the Google Calendar API for the selected calendars' events (expanded instances, in the `timeZone` query parameter's zone) and merges them with the stored rows; a `google:<calendarId>:<eventId>` id on `POST/PATCH/DELETE /calendar-events` goes straight to Google. `POST /calendar-availability` accepts those selected `google:<calendarId>` ids and treats a failed or truncated Google read as incomplete, so no times are suggested. A Google outage returns the stored events with a `googleError` message rather than failing the request. A connection with no calendar chosen (a first connection, or one to a different Google account) starts with every calendar on the account selected, up to the 50 a selection holds; `action=complete` answers `selectedAll: true` when it did that, and reconnecting an account keeps the selection it had. `PATCH /google-calendar` with `calendarId` and `color` gives a selected calendar its own colour in Cookie (a hex value, or `null` for Google's again); it is kept in the selection snapshot beside the Google colour, nothing is written to Google, and it lasts for as long as the calendar stays selected. The save answers `409` if the selection changed since it was read. Repeating events can be edited one occurrence at a time; changing how one repeats, and attendees, stay in Google Calendar.

Refresh and access tokens are stored per user in `google_calendar_connections` (migration `0091`), encrypted with AES-256-GCM under `GOOGLE_TOKEN_ENCRYPTION_KEY`; the browser never receives a Google token. Disconnecting revokes the grant with Google and deletes the row. A refresh refused with `invalid_grant` marks the row `needs_reauth` so Settings can offer "Reconnect" while keeping the calendar selection.

Migration `0102_google_calendar_browser_binding.sql` adds the ten-minute linking transaction. `action=authorize` returns a verifier which the SPA saves in `sessionStorage`, separately from the Google consent URL. The callback stages the code encrypted and redirects with a new random completion handle in the fragment. Only an authenticated `action=complete` matching the original user, verifier, and completion handle can atomically consume the transaction and exchange the code. A forwarded consent URL, another tab without the verifier, replay, or an account switch cannot complete linking. Old in-flight transactions must be restarted after the migration. Deploy migration 0102, the calendar Worker, and the updated SPA together; previously loaded clients must reload before linking.

`cookie-web-search` uses the same three secrets so calendar event search and the assistant can include matching events from the selected Google calendars. Without them, native event search still works. A Google outage or a truncated Google listing still returns native hits and reports `googleError` or `truncated` the way `GET /calendar-events` does.

The Calendar Worker needs three secrets, set once with `wrangler secret put` (they are deliberately not listed in the `Deploy` workflow, like `EMAIL_FROM`, so an account without them can still deploy — the feature then reports itself as not configured). `cookie-web-ai` needs the same three secrets so `POST /command-plan` can treat selected Google calendars as busy time when it proposes a slot. Set the same three on `cookie-web-search` if event search should include Google calendars:

| Name                          | Purpose                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GOOGLE_CLIENT_ID`            | OAuth 2.0 **Web application** client from the Google Cloud console, with the Google Calendar API enabled on its project.             |
| `GOOGLE_CLIENT_SECRET`        | That client's secret.                                                                                                                |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Rotating it invalidates every stored connection; users reconnect from Settings. |

Register the callback as an authorised redirect URI on that client: `https://calendar-api.infinitywave.online/google-calendar/callback` in production, and `http://localhost:8787/google-calendar/callback` for `npm run dev -- cookie-web-calendar`. The consent screen requests `calendar.events`, `calendar.calendarlist.readonly`, `openid` and `email`; the first two are sensitive scopes, so a production app needs Google's verification (a testing-mode app works for listed test users). Apply migrations `0091_google_calendar.sql` and `0102_google_calendar_browser_binding.sql` before deploying this Worker, then deploy Cookie-Web for the Settings UI.

### Todoist sync

`cookie-web-tasks` mirrors a Todoist account into the Tasks app from Settings → Tasks → Todoist. The person pastes their Todoist API token; the Worker checks it against Todoist (`GET /api/v1/user`), stores it encrypted (AES-256-GCM under `TODOIST_TOKEN_ENCRYPTION_KEY`, the same `shared/token-crypto.js` the Google Calendar connection uses) in `todoist_connections` together with the account's email and time zone, and from then on syncs on a schedule. The schedule is the Todoist Sync automation in `cookie-web-automations` (see [Automations](#automations)): it starts as hourly between 07:00 and 20:00 in that time zone, is changed or switched off in Automations, and its runs call `POST /tasks/todoist/sync` as the connection's owner; this Worker has no Todoist cron. The connection's `enabled` flag only decides whether a new connection's automation starts switched on. **Sync now** in Settings (`POST /tasks/todoist/sync`, four runs per minute per user) runs the same code at once. The browser never receives the token; Settings shows its last four characters.

Two further switches on the connection, **Sync projects** (`sync_projects`) and **Sync tasks** (`sync_tasks`, migration `0094`, both on by default), choose what a run mirrors. With projects off, no `task_projects` row is written, moved or removed; tasks are filed under the mirrored project Cookie already holds, or in the Inbox when it holds none. With tasks off, no section or task row is touched (a vanished project holding tasks is unlinked rather than deleted, so the cascade cannot take them), only `GET /projects` is read from Todoist, and the completion cursor `tasks_synced_at` (migration `0095`; the last run that read tasks; `last_synced_at` stays the last successful run of any kind) stands still, so completions made meanwhile are still found when tasks resume. `PUT /tasks/todoist { enabled?, syncProjects?, syncTasks? }` flips any of the three; a flag left out keeps its stored value.

Todoist reads retry a server error (`5xx`) once after one second, repeating only the failed page with a fresh 15-second request timeout. Authentication errors, other client errors (including rate limits), and malformed successful responses fail immediately. A second server failure still records a failed sync for the next scheduled or manual run.

The sync mirrors Todoist into Cookie (`src/todoist/todoistSync.js`); the one thing that goes back is a mirrored task's completion, described below. Each run reads every project, section, open task and the last month (or since an hour before the previous run that read tasks) of completed tasks, never over a window wider than 89 days because Todoist refuses one over three months, then under the owner's task advisory lock:

- Projects become `task_projects` rows under their Todoist parent; the Todoist Inbox is Cookie's Inbox (`project_id IS NULL`) and gets no row. Archived and deleted projects are left out.
- Sections become dividers (`kind = 'divider'`) headed with the section name, keyed `section:<id>`, followed by the tasks in them. Within a project the order is unsectioned tasks, then each section and its tasks, in Todoist's order, with positions counted from one so Cookie-authored rows (positioned at epoch seconds) follow the mirrors.
- Tasks keep their parent, content, description, labels (normalised like Cookie's own: lowercase, spaces to underscores, no `@`/`#`), priority (Todoist's 4-is-urgent becomes Cookie's 1), due date and time (in the task's zone, or the account's) and a repeat rule when Cookie can phrase it (`every monday`, `every 3 days`, …). A task whose parent Cookie cannot see becomes top-level; a task in a project the run does not know (one Todoist no longer lists as live, or one Cookie holds no mirror of while projects are switched off) goes to the Inbox, after the Inbox's own rows, without its section.
- A mirrored task Todoist no longer lists as open is marked completed when it appears in the completed list and deleted otherwise. A mirrored project that vanished is deleted when only mirrors depend on it and unlinked (kept as an ordinary project) when a Cookie-authored task or sub-project lives in it. Rows with a null `todoist_id` are never touched.
- A mirror whose Todoist fields have not changed is not rewritten, so an unchanged task gets no new activity entry and no reindex on every run.

Every mirror carries its Todoist id in `task_projects.todoist_id` / `task_items.todoist_id` (migration `0093`), so a later run updates the same rows. Editing a mirrored task in Cookie (its title, date, labels, project) is overwritten by the next run; make those changes in Todoist.

Completing a mirrored task in Cookie completes it in Todoist, and marking it not done again reopens it there (`src/todoist/todoistPush.js`, `POST /api/v1/tasks/{id}/close` and `/reopen`). Completing a repeating task closes it in Todoist too, which moves it to its next occurrence there as it does here. The `PATCH /task-items` that changes the completion records what Todoist has yet to be told in `task_items.todoist_pending` (`close` or `reopen`, migration `0116`) in the same statement, and the change is sent once the write has committed, on the request's deferred queue, so Todoist normally agrees within a second. The column is cleared when Todoist answers. Whatever is still set is sent by the next run before it reads Todoist, twenty changes a run at most, and counted in the run's summary as `pushed`. The read, send and clear run under a per-user advisory lock (`hashtextextended(user_id, 2)`, apart from the task lock), so the push after a `PATCH` and the push at the start of a run cannot both send the same change:

- A rate limit, a server error or a timeout leaves the change pending. In a run it also fails the run, so nothing is applied over a completion Todoist never received; the next run tries again.
- A rejected token (401) fails the run with the reconnect message, as a rejected read does.
- Any other refusal (the task was deleted in Todoist, or Todoist will not change it) drops the change, logged as `todoist_push_refused`; the run that follows then takes Todoist's word for the task.
- A row still carrying a change when a run writes its plan (more were waiting than one run sends, or it changed while the run was reading) keeps its completion and due date as Cookie has them, and is neither completed nor removed, until a later run has sent it.
- Nothing is sent while **Sync tasks** is off; the changes wait and go out with the first run after it is switched back on. Saving a token for a different Todoist account discards them with the links.

A request is sent once and never retried in place, because closing a repeating task twice would skip an occurrence. The same can still happen when Todoist took a close but its answer was lost: the change stays pending and is sent again. Undoing the completion of a repeating task in Cookie is not sent to Todoist; the next run brings back Todoist's date.

The search index is refreshed after each run (deferred on the request's queue for a manual run, inline for the cron); the weekly drift sweep covers any miss.

The last run's outcome (`last_synced_at`, `last_sync_status`, `last_sync_error`, `last_sync_summary`) is stored on the connection and shown in Settings. A token Todoist rejects (401/403) is recorded as failed with a reconnect message and is not reported to Sentry; any other failure is. Disconnecting deletes the token row and keeps the mirrored rows, still linked, so reconnecting the same account picks them up in place. Saving a token that belongs to a different Todoist account (judged on the Todoist user id, or the email when an id is missing) unlinks the previous account's mirrors first — they stay as ordinary Cookie rows — and resets the completion cursor, so the new account's first sync cannot complete or delete them.

The Worker needs one secret, set once with `wrangler secret put` (deliberately not listed in the `Deploy` workflow, like the Google secrets, so a deployment without it still works — the Todoist routes answer 501 and the cron does nothing):

| Name                           | Purpose                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `TODOIST_TOKEN_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Rotating it invalidates every stored connection; people enter their token again. |

Apply migrations `0093_todoist_sync.sql`, `0094_todoist_sync_options.sql`, `0095_todoist_tasks_synced_at.sql` and `0116_todoist_pending_completion.sql` before deploying this Worker, then deploy Cookie-Web for the Settings UI. `PATCH /task-items` writes `todoist_pending` on every update, so a Worker deployed ahead of `0116` fails task edits.

### Reminders

Apply `0146_reminders.sql`, deploy `cookie-web-calendar` to preserve subscribed event IDs across refreshes, then deploy `cookie-web-notifications` and Cookie-Web. No additional secrets or triggers are needed. Settings → Notifications uses `GET /reminders` and `PUT /reminders` with `{ eventMinutes, taskDue, timeZone }`. Event lead time is null (off) or 5, 10, 15, 30 or 60 minutes. Both kinds start off. Cookie calendar events use the saved IANA zone. Open tasks use their own due time and zone. All-day events, date-only tasks and live Google calendars are excluded.

The minute cron checks the last five minutes, expands recurring events and queues each local occurrence once. Delivery rechecks the source and preferences. Private Realtime pings carry only the reminder ID. An open browser with notifications enabled claims and acknowledges it via `POST /reminder-event`. ntfy publishes independently through the enabled subscription. Failed attempts retry on subsequent ticks until the five-minute window closes. Expired keys are retained for a day to cover repeated clock hours.

### ntfy notifications

`cookie-web-notifications` pushes a notification for each new email to the [ntfy](https://ntfy.sh) server and topic the person enters in Settings → Notifications → ntfy notifications: any `https://` ntfy server (ntfy.sh or self-hosted), a topic of up to 64 letters, digits, hyphens or underscores, and optionally an access token for a reserved topic or a server that requires authentication. `PUT /ntfy { serverUrl, topic, accessToken? }` saves them and turns delivery on. Omitting `accessToken` keeps the stored token for the same normalized server URL. Changing the server URL clears the previous token and its hint unless you supply a replacement. Sending `null` explicitly removes the token. `GET /ntfy` returns the subscription without the token (only its last four characters as `tokenHint`), plus `defaultServerUrl` (the `NTFY_BASE_URL` var, used to prefill the form) and `tokensSupported`. `DELETE /ntfy` pauses delivery and drops the queued alerts while keeping the settings; `POST /ntfy/test` publishes a test message at once. There is no `POST /ntfy`. The server URL must name a public host: IP literals, names without a dot or with a numeric top label, and `.localhost`, `.local`, `.internal`, `.lan` and `.home.arpa` names are refused with `invalid_server_url`, every publish goes through `shared/safe-https.js`, which refuses a server whose name resolves to a private address, and the Worker runs with `global_fetch_strictly_public`. A publish does not follow redirects; a redirect counts as a failed publish, so the token cannot be led to another host.

The database trigger queues an event per allowed new email for users whose subscription is enabled (migration `0077`); the cron drains the queue every minute, publishing the subject as the title and the plain-text body (truncated) to `<serverUrl>/<topic>` with `Authorization: Bearer <token>` when a token is stored. Mail in a muted thread is never published, and muting a thread (`cookie-web-messages`) deletes its events not yet published. Two Cookie accounts cannot share a topic on one server (unique on `(server_url, topic)`, migration `0110`): the save answers `409 topic_taken`.

The token is encrypted at rest with AES-256-GCM under one secret, set once with `wrangler secret put` (deliberately not listed in the `Deploy` workflow, like the Google and Todoist keys, so a deployment without it still works — tokens are then refused with `501 tokens_not_configured` and Settings hides the field):

| Name                        | Purpose                                                                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `NTFY_TOKEN_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Rotating it invalidates every stored token; people enter their token again in Settings. |

Apply migration `0110_ntfy_user_servers.sql` before deploying this Worker, then deploy Cookie-Web for the Settings form.

### Task comments and attachments

`cookie-web-tasks` keeps a discussion thread on each task in `task_comments` (migration `0096_task_comments.sql`, apply before deploying this Worker) and serves it under `/task-comments` (`src/tasks/taskComments.js`). An entry holds text, one attached file, or both; the file's bytes go to the private `cookie-files` R2 bucket (binding `FILES`) under `<user_id>/<uuid>`, exactly as Documents uploads do, with the same 25 MB cap, type sniffing and 60-per-minute rate limit. The row is the source of truth; the object key never reaches the browser, and bytes only leave through the attachment route after an ownership check.

| Route                                             | Behaviour                                                                                                                                                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /task-comments?task=<uuid>[&after=<cursor>]` | The thread of one owned task, oldest first, 100 per page with a `nextCursor`. Each entry carries `body`, `attachment` (`name`, `mimeType`, `sizeBytes`, or null), `mine`, `editedAt` and the stamps                             |
| `POST /task-comments`                             | `multipart/form-data` with `task`, optional `body` (up to 10,000 characters) and optional `file`; at least one of the two. The task must be the caller's. The object is written first and removed again if the row insert fails |
| `PATCH /task-comments/:id`                        | `{ body?, attachment?: null }` on the caller's own entry: replaces the text, or drops the file from an entry that keeps its text; either stamps `edited_at`. An entry is never left with neither text nor file (400)            |
| `DELETE /task-comments/:id`                       | Deletes the caller's own entry, then its object; a failed object delete is reported to Sentry, not surfaced (204)                                                                                                               |
| `GET /task-comments/:id/attachment`               | The bytes, for the task's owner, served `inline` only for sniffed JPEG, PNG, GIF, WebP and PDF, otherwise as an `attachment`, always `nosniff`                                                                                  |

`task_comments.task_id` cascades from `task_items`, so deleting a task (`DELETE /task-items`), a project (`DELETE /projects`, which cascades to its tasks) or a vanished Todoist mirror (`src/todoist/todoistSync.js`) takes threads with it without the Worker seeing their keys. Each of those paths reads the owner's attachment keys before the delete (`attachmentKeysOf`) and afterwards removes the objects of the keys that no longer have a row (`deleteVanishedAttachments`); nothing is read back when the owner had no attachments. Without the `FILES` binding a comment carrying a file answers `503` while text comments keep working.

### Composer attachment uploads

Cookie-Web and the iOS app post each file to `cookie-web-send`, which stores it
in the private `cookie-files` R2 bucket
([`src/attachments.js`](workers/cookie-web-send/src/attachments.js)):

| Route                                           | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /send/attachments`                        | `multipart/form-data` with one `file` field, at most 17 MB (the outbound ceiling in `src/outbound.js`), rate-limited per user under the `attachment-upload` scope. The bytes land under `outbound-attachments/<user id>/<random id>/`; the filename is reduced to a control-character-free basename; the declared MIME type is kept only when well-formed. Answers `201 { attachment: { id, filename, content_type, size_bytes } }`, whose id `attachmentIds` on cookie-web-drafts and `POST /send` accept. The object key never leaves the server. `503` without the `FILES` bucket binding, `413` past the size cap, `429` when the allowance is spent. |
| `DELETE /send/attachments/:id[?draftId=<uuid>]` | Ports the Vercel route's reference-aware delete: with `draftId` (a draft the caller owns) the upload is first unlinked from that draft, then the row is deleted (`204`) only when no draft, no pending or sending scheduled send and no unresolved delivery still references it; otherwise it is kept (`409`). `404` for an id that is not the caller's.                                                                                                                                                                                                                                                                                                  |

A cleanup pointer is recorded in `object_cleanup_jobs` between the R2 put and
the row insert (24-hour grace), so a request that dies in between is collected
by the cleanup cron like any other abandoned object; a failure the handler does
see removes the object at once. The row's own delete trigger (migration 0103)
queues physical deletion on `DELETE`. `queueObjectCleanup` now lives in
[`shared/objectCleanup.js`](shared/objectCleanup.js) because both Workers record
pointers; `cookie-web-tasks` re-exports it.

### Stored files

Mail attachments, composer uploads, document images, document files and task
comment files all live in the private `cookie-files` R2 bucket.
[`shared/storedFiles.js`](shared/storedFiles.js) reads and deletes the first
three, which were in Vercel Blob until December 2026:

- `attachments.blob_url` and `outbound_attachments.blob_url` hold the R2 object
  key for new files and the old private Blob URL for earlier ones. The key is
  that URL's pathname. Do not rewrite the old values: a changed `blob_url`
  queues the old file for deletion and drops its search text.
- Document blocks keep an image as an `https://….private.blob.vercel-storage.com/documents/…`
  URL, which Cookie-Web and the `document_image_paths` database function both
  recognise. The host is only a label and is never requested; the browser reads
  the image from `GET /tasks/document-image-content?url=`.
- `object_cleanup_jobs.storage` is still `blob` for these files and `r2` for
  document and task comment files.

### File backup

After object cleanup, the hourly `cookie-web-tasks` cron copies every file the
private `cookie-files-backup` bucket does not hold yet, at most 400 a run
([`src/files/fileBackup.js`](workers/cookie-web-tasks/src/files/fileBackup.js),
binding `BACKUP_FILES`). R2 checks each copy against the original's MD5. A copy
is never overwritten.

- A bucket lock refuses to delete or replace any copy for its first 30 days.
- A copy is removed once Cookie deleted the file itself, with a completed
  `object_cleanup_jobs` row, more than 31 days ago. A file that goes missing any
  other way keeps its copy. So a deleted file can be recovered for a month, and
  is gone from both buckets after that.
- `file_backup` logs `copied`, `waiting` (left for the next run), `failed`,
  `differing` (a copy whose size no longer matches the file), `removed` and
  `only_in_backup`, without object keys. Failures reach Sentry as `file_backup`.

Both buckets are in the same Cloudflare account, so this covers a mistaken
deletion, not the loss of the account. It covers files only, not the database.

Create the bucket and its lock before deploying:

```sh
npx wrangler r2 bucket create cookie-files-backup --location weur
npx wrangler r2 bucket lock add cookie-files-backup keep-30-days "" --retention-days 30 --force
```

To restore files, see [RUNBOOK.md](RUNBOOK.md#restore-files-from-the-backup).

### Sending limits and refusals

`POST /send` allows ten immediate sends a minute per user
(`OUTBOUND_SENDS_PER_MINUTE`) and, on top of that, 300 sends or schedules in a
24-hour fixed window (`OUTBOUND_SENDS_PER_DAY`, rate-limit scope
`outbound-email-daily`); past either it answers `429`. A delivery the provider
refused is `422` with `code: DELIVERY_REJECTED` and no `Retry-After`, since the
same request would only be refused again; Cookie-Web then lets the draft be
edited and sent again. A failure before the provider was called (an attachment
that could not be read, or the isolate's attachment payload slot staying busy)
is `503` with `code: DELIVERY_NOT_SENT` and `Retry-After`: the attempt it
counted is given back, and a retry with the same `requestId` resumes the same
delivery. A scheduled send that stops that way goes back to pending without
spending an attempt or its per-minute slot.

### Sending provider

`cookie-web-send` sends through
[Cloudflare Email Sending](https://developers.cloudflare.com/email-service/)
with its `EMAIL` binding (`send_email` in `wrangler.jsonc`), so there is no API
key. `EMAIL_FROM` must be an address on a domain onboarded there.

- Cloudflare has no idempotency key. A send it certainly did not accept (a rate
  or daily limit, or a sending domain that is not ready) is retried. A send with
  no clear answer, such as a timeout, is marked uncertain and never sent again
  without the owner's decision.
- The whole encoded message is capped at 25 MiB, so attachments are limited to
  17 MB in all (`MAX_OUTBOUND_ATTACHMENT_BYTES`).
- `cookie-web-messages` can send mailto unsubscribe requests the same way, but
  has no binding, so it hands the client a `mailto:` link instead.

### Cc and Bcc recipients

`POST /send` takes optional `cc` and `bcc` beside `to`, each a comma-separated
list of addresses. A blank or absent line means nobody. A line that is present
but unusable (an entry that is not an address, or a value that is not a
string) rejects the request with `400` rather than sending without it. To, Cc
and Bcc together are limited to 20 recipients (`MAX_OUTBOUND_RECIPIENTS`).

Both lines go to the provider as `cc` and `bcc`, are kept in the delivery ledger with
the rest of the frozen request, and are written to the sent copy's
`messages.recipients`, Bcc included. They join the immediate-send idempotency
key and the scheduled-send request hash only when someone is on them, so a
request without copies keeps the key it had before these lines existed.

- Send Later keeps the lines in `scheduled_sends.cc_addresses` and
  `bcc_addresses` until the flush delivers them. `DELETE /send/scheduled`
  returns them as `ccAddresses` and `bccAddresses`.
- `cookie-web-drafts` accepts `cc` and `bcc` on `POST /drafts` and
  `PATCH /drafts/:id` and returns them from `GET /drafts/:id`. A client that
  sends neither field leaves the stored lines alone.

The four columns come from migration `0114_cc_bcc_recipients.sql`.
Both Workers read them through `to_jsonb(row) ->> 'cc_addresses'`, which
answers `NULL` for a column that does not exist yet, and write them with a
statement of their own that runs only when a line is used or has changed. A
Worker deployed before the migration behaves as it did; only a draft or a Send
Later that has a Cc or Bcc line fails until the migration is applied. Deploy
`cookie-web-send` and `cookie-web-drafts` before the Cookie-Web release that
offers the two lines: a Worker that predates them ignores `cc` and `bcc`, and
the mail would go out without the people copied on it.

### Calendar invitations

Cookie answers a calendar invitation received by email and keeps the calendar in
step with the organiser. It needs migration
`0113_calendar_invitations.sql`, which adds `calendar_invitations` and
`calendar_events.invitation_id`. Apply it before deploying `cookie-web-messages`
and `cookie-web-send`; until it is applied the messages Worker reports no
invitation and the reader keeps its plain "Add to calendar" offer.

An invitation is one event as its organiser describes it, identified by the
iCalendar `UID` plus, for one occurrence of a repeating event, that occurrence's
`RECURRENCE-ID`. `SEQUENCE` and then `DTSTAMP` order its revisions.

| Step                    | Where                                                                                                  | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read the mail           | `GET /messages/calendar-invite` ([`invitations.js`](workers/cookie-web-messages/src/invitations.js))   | A `text/calendar` attachment with `METHOD:REQUEST` or `METHOD:CANCEL` is recorded as a revision of its invitation. A newer revision updates the stored row and any calendar entry made from it, and a higher `SEQUENCE` clears the answer, since the organiser changed what was answered. A cancellation marks the invitation cancelled and removes its entry. An older or repeated revision changes nothing, so mail can be read in any order. A revision naming a different organiser from the stored one is ignored. The response gains `calendar_invitation`. |
| Answer                  | `POST /send/invitation-reply` ([`invitationReply.js`](workers/cookie-web-send/src/invitationReply.js)) | Body `{ invitationId, response: "accepted" \| "tentative" \| "declined", timeZone }`. Mails the organiser an iTIP `REPLY` (RFC 5546) as a `text/calendar; method=REPLY` part with the invitation's `UID`, `SEQUENCE` and `RECURRENCE-ID` and one `ATTENDEE`, stores the answer, and files the event (accepted, tentative) or removes it (declined). Nothing is sent before this call.                                                                                                                                                                             |
| Keep the calendar right | [`shared/calendarInvitation.js`](shared/calendarInvitation.js)                                         | An invitation has one set of `calendar_events` rows, replaced as a set inside the transaction that holds the invitation row. A unique index on `(invitation_id, event_date)` is the database's own guarantee. Times are placed on the clock of the `timeZone` the browser sent. A daily, weekly, monthly or yearly series becomes one repeating row; a rule the calendar cannot express (an interval, a count, "second Tuesday") stores its first occurrence only. An all-day invitation is one row per day.                                                      |

**Who can answer.** Cookie sends mail as one address, `EMAIL_FROM`. An
organiser's calendar matches a reply to a guest by address, so Cookie answers
only when that address is on the guest list. An invitation sent to another of
the person's addresses (their account address, or the address the message was
delivered to) is reported with `reply_blocked: "alias"` and the reader explains
it; Cookie does not answer for an address it cannot send from. `not_invited`
means none of the guests is the person's, and `cancelled` and `not_configured`
are what they say. `cookie-web-messages` reads `EMAIL_FROM` to report this and
`cookie-web-send` enforces it, so both must hold the same value.

**No duplicate replies.** Each answer is one row in the delivery ledger, keyed
`invitation-reply/<invitation id>/<sequence>/<answers given so far>/<response>`.
A retried request finds the same row and the provider is never asked twice for
it; the same answer given again sends nothing; a change of mind, including back
to an earlier answer, is a new key and a new reply. A delivery the provider
rejected or could not confirm moves the invitation to its next key, so the
person can answer afresh. A new answer drops any earlier one that is still
waiting to go out, so it cannot follow the newer one. While an earlier answer is
being sent, the new one gets a 503 with `DELIVERY_PENDING`.

**Limits.** An invitation is recorded when its mail is read, not when it
arrives, so an update or cancellation that is never opened leaves the calendar
as it was. One changed occurrence of a series is answered on its own but is not
added while the series itself is on the calendar, because `calendar_events`
cannot move a single occurrence. Replies from guests to events the person
organises (`METHOD:REPLY`), counter-proposals and delegation are not handled.

### Private object cleanup

Apply migration `0103_durable_object_cleanup.sql` before deploying `cookie-web-tasks` and the updated outbound attachment handlers. Metadata deletion and replacement transactionally record a job for mail attachments and uploads, document files, and task attachments, including database cascades. New R2 uploads record a provisional job before writing bytes, so a failed metadata insert or interrupted request remains recoverable. Immediate R2 cleanup is still attempted for responsiveness; the durable job retries failures.

`DELETE /recycle-bin` answers 409 for an email whose attachment a scheduled email has yet to send. Emptying the bin and the 30-day purge skip such an email until the scheduled one has gone. Deleting an email for good also removes it from Meilisearch. If Meilisearch refuses, nothing is deleted: the route answers 503 and the purge tries again next hour.

A deleted task or project goes to the bin with its sub-tasks or sub-projects, comments, attached files and dependencies (`src/tasks/taskArchive.js`). Apply migration `0168_recycle_bin_projects_and_attachments.sql` before deploying `cookie-web-tasks`: `recycle_bin_attachments` keeps the files until the entry is restored or deleted for good. A task or project mirrored from Todoist is restored onto the copy the sync has made since. If Todoist no longer has it, it comes back as an ordinary Cookie one, so that the next sync does not delete it. Restoring an email that Email Expiry deleted also marks it Keep.

A restore names the columns it puts back, so a migration that adds one to `documents`, `document_files`, `calendar_events`, `task_projects`, `task_items`, `task_comments` or `task_dependencies` must add it to the restore as well (`src/recycleBin.js`, `src/tasks/taskArchive.js`). `migrations/__tests__/recycle-bin-columns.test.js` fails until it is.

The hourly tasks cron processes up to 50 jobs. It rechecks live references. A job whose object still has its row (`document_files`, `task_comments`, `recycle_bin_attachments`, `attachments` or `outbound_attachments`; an upload records its key before the row exists) is deleted, because that row's cleanup trigger queues the key again when the row goes. A job held by a document image reference or an unresolved outbound delivery snapshot (migration 0104), which no trigger watches, is kept and rechecked a day later. The cron leases jobs for five minutes, retries failures with capped backoff, and records completion only after storage confirms deletion. Missing storage bindings retain jobs. Completed tombstones reject delayed registration of a deleted URL. `object_cleanup` logs contain processed, released, retained, failed, pending, and oldest-seconds counts without object paths; alert on failures or a growing due backlog. Inspect `object_cleanup_jobs WHERE deleted_at IS NULL AND available_at <= now()` to diagnose overdue work. Keep the database queue and the storage inventory in backup/restore planning.

Document images are registered before upload. Database triggers maintain references from both documents and templates, so copied image URLs stay alive until their last reference disappears. Unreferenced or abandoned images have a 24-hour grace period; the next cron marks them for deletion, and stale saves must re-upload once deletion begins. Signing refuses images already being deleted. Legacy images referenced by existing documents/templates are backfilled by the migration; the cron discovers another 100 legacy `documents/` objects per tick with a persisted cursor, then gives discoveries the same grace period. This inventory does not reconstruct R2 or mail attachment pointers lost before migration 0103; auditing those historical orphans requires a separate storage inventory. Tombstones and cleanup metadata survive account deletion so private bytes can still be removed.

## Dependency upgrades

The October 2026 refresh upgrades `postal-mime` from 3.0.1 to 4.0.11.
[The v4 release notes](https://github.com/postalsys/postal-mime/releases/tag/v4.0.0)
require Node.js 20+, introduce TypeScript declarations and ESM/CommonJS builds,
move the internal ESM entry point, and widen attachment disposition types to
accept arbitrary Content-Disposition tokens. No additional deprecations are
listed. Cookie imports the package by name and normalizes attachment metadata,
so no application migration is needed. CI uses Node.js 22; Cloudflare Workers
provide the required web APIs. Existing ingest parser tests, type checks and
Worker dry runs cover the upgrade; no schema or pipeline changes are required.

`postgres` stays on major 3. Version 4 made every database request hang in
production on 2026-12-17 while `/health` and CI stayed green;
`shared/postgres-pin.test.js` fails on any other major. See the runbook's
[postgres.js must stay on v3](RUNBOOK.md#postgresjs-must-stay-on-v3) before
upgrading it.

## Database migrations

The Supabase Postgres schema is shared by these Workers, Cookie-Web and Cookie-iOS. Its append-only SQL migrations live in [`migrations/`](migrations/) and are applied by [`migrations/migrate.sh`](migrations/migrate.sh):

```sh
export DATABASE_URL='postgres://...'
./migrations/migrate.sh
```

The `Migrate Database` workflow runs the same script after the `Lint and Test` workflow passes for a push to `main` (a migration whose tests fail is never applied), and can be started by hand. It reads the `DATABASE_URL` repository secret, which must be the IPv4-reachable Supabase session pooler and a role that may alter the schema; the search reindex and drift-repair workflows use the same secret. Applied filenames are recorded in `schema_migrations`, so a run only applies files that are not recorded yet.

Merging a migration applies it once CI passes; deploying a Worker stays a separate, manual step. Merge the migration, wait for `Migrate Database` to succeed, then run `Deploy` for the Workers that need it. `Deploy` fails before deploying anything while a migration in its commit is missing from production's `schema_migrations`. Change the schema expand/contract, so that deployed code tolerates both the old and the new schema; see the runbook's [Schema changes: expand, then contract](RUNBOOK.md#schema-changes-expand-then-contract). See [migrations/README.md](migrations/README.md) for conventions and per-migration notes.

The migrations lived in Cookie-Web until November 2026. Their earlier history is in that repository.

## Validation

```sh
npm audit
npm run format:check
npm run lint
npm run knip
npm run types -- --all --check
npm run typecheck
npm run test:db -- --coverage
npm run dry-run -- --all
```

CI measures all application JavaScript under `workers/*/src/` and `shared/`,
including files not imported by tests. Test files are excluded. Coverage is
reported without a minimum percentage requirement. The GitHub Actions job summary
shows overall line, statement, function, and branch coverage. Download the
`unit-coverage` artifact and open `lcov-report/index.html` to browse coverage by
file; detailed JSON, JSON summary, and LCOV data are also included. Reports are
generated and published even when tests fail. `npm run test:db` runs the same
suite without collecting coverage.

### Database tests

The suites that need PostgreSQL run against the real schema: every migration,
applied in order. Run the whole test suite with them, the way CI does, with:

```sh
npm run test:db
```

It needs Docker. It starts (or reuses) one disposable `pgvector/pgvector:pg17`
container named `cookie-test-postgres` on `127.0.0.1:54329`, sets
`TEST_DATABASE_URL` to it and runs Vitest; arguments go to Vitest, so
`npm run test:db -- document-versions` runs one suite. Remove the container with
`docker rm -f cookie-test-postgres`. With `psql` installed the migrations apply
in seconds; without it the script uses the container's `psql`, which is slower.

Before any test runs, the Vitest global setup
([`test/database/globalSetup.js`](test/database/globalSetup.js)) creates a
template database holding what Supabase provides before migration 0001 (the
`anon`, `authenticated` and `service_role` roles, the `extensions` schema with
`vector`, and stand-ins for `auth.jwt()` and Realtime, in
[`test/database/supabase-stand-ins.sql`](test/database/supabase-stand-ins.sql)),
then runs `migrations/migrate.sh` over it. A migration that fails to apply on
top of the ones before it fails the run, and
`migrations/__tests__/migration-chain.test.js` checks every file was recorded,
in order. Each suite then gets its own copy with `CREATE DATABASE ... TEMPLATE`
(`createMigratedDatabase` in [`test/database/index.js`](test/database/index.js)),
so suites run in parallel and never share rows. A test of what a migration does
to rows written before it uses `createDatabaseBefore`, which migrates a new
database up to that migration and applies the rest when the test says so.
[`test/database/fixtures.js`](test/database/fixtures.js) inserts the users,
threads and messages the schema requires.

`npm test` without `TEST_DATABASE_URL` skips the database suites; in CI their
absence is an error. `TEST_DATABASE_URL` must point at a loopback server: the
setup creates and drops `cookie_test_*` databases on it.

`npm run knip` fails on unused files, dependencies and exports. It runs
twice: once with tests counted as importers, and once in production mode,
where only the Worker entry points and `scripts/` count, so code that only its
tests use is reported. Delete such code, or drop the `export` when only its
own file uses it.

### AI Gateway

Every OpenAI call (`shared/openai.js` resolves the URL) goes straight to `api.openai.com` unless the Worker's vars carry both `CLOUDFLARE_ACCOUNT_ID` and `AI_GATEWAY_ID`, in which case it is routed through that [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/) for per-request logs, cost tracking, retries and caching. The request and response shapes and the `OPENAI_API_KEY` secret are unchanged. Eight Workers call OpenAI: `cookie-web-ai`, `cookie-web-automations`, `cookie-web-calendar`, `cookie-web-messages`, `cookie-web-search`, `cookie-web-tasks`, `data-enricher` and `mail-app-ingest`; each calls `configureOpenAi(env)` at its entry point.

## Deployment

Production deployment is intentionally manual through the GitHub Actions `Deploy` workflow. Merging to `main` deploys nothing: it runs `Lint and Test` and then `Migrate Database`, and the Workers keep running the last deployed code until `Deploy` is run. Keep the default `all` target to validate the repository once and deploy every Worker sequentially in `workers/manifest.json` tier order, or enter one Worker directory name to publish only that Worker. Individual deployments dry-run the selected Worker again. Each Worker synchronizes only the GitHub secrets its manifest entry lists, so no Worker receives another Worker's credentials. Every version is tagged with the commit, each Worker with a public `/health` is checked after it deploys, and `all` carries on past a failed Worker and reports every result in the run summary. See [RUNBOOK.md](RUNBOOK.md#deploy).

Required repository secrets:

- `CLOUDFLARE_API_TOKEN`: needs Queues edit permission as well as Workers, because `mail-app-ingest` consumes a queue
- `CLOUDFLARE_ACCOUNT_ID`
- `DATABASE_URL`: read by `Migrate Database`, by `Deploy`'s check that production has every migration in the commit, and by the search workflows (see [Database migrations](#database-migrations))
- `OPENAI_API_KEY`
- `SENTRY_DSN`
- `MEILISEARCH_API_KEY`, `MEILISEARCH_REINDEX_KEY` and `MEILISEARCH_CHAT_API_KEY` — the three Meilisearch keys (RUNBOOK, "Where Meilisearch runs" and "Assistant chat")
- `HTTP_TRIGGER_TOKEN` — shared manual-trigger secret for `data-enricher`'s and `scheduled-send-flusher`'s own `POST /run` HTTP endpoints. `data-enricher` also accepts `POST /run?phase=today` (rebuild inbox triage and news and check commitments), the legacy `?phase=digest` name (inbox triage alone) and `?phase=news_picks` (the [news picks](#news-picks) alone); Cookie-Web's AI Today refresh calls the first through `POST /tasks/refresh`, so its `ENRICHER_TRIGGER_TOKEN` must match this value.

News generation is enabled in `data-enricher`. `GITHUB_API_TOKEN` is optional and raises the GitHub search rate limit; Product Hunt similarly drops out when its token is unset. Existing news snapshots and extracted tasks remain stored and readable. `/run?phase=today` and an unqualified `/run` rebuild inbox triage plus news, while the legacy `digest` phase rebuilds triage only.

- `COOKIE_WEB_FLUSH_TOKEN` — bearer secret `scheduled-send-flusher` sends to `cookie-web-send`'s `POST /send/flush`; must match that Worker's `SCHEDULED_SEND_FLUSH_TOKEN` secret, which `Deploy` sets from this same GitHub secret.

After the first deployment, configure the domain's Cloudflare Email Routing catch-all rule to invoke `mail-app-ingest`. `blog-email-publish` has its own address rule and token; see [Blog email publishing](#blog-email-publishing).

See [RUNBOOK.md](RUNBOOK.md) for deployment checks, AI recovery, secret rotation, and rollback.

### Habit tracking

Apply `0144_task_habits.sql` before deploying `cookie-web-tasks`. The authenticated `GET /task-habits` response contains the caller's habits, dated schedules and ordered completion dates. `POST /task-habits` accepts a name, ISO weekdays in `days` (Monday 1 through Sunday 7), an IANA `timeZone` and an optional local `startDate`. `PATCH /task-habits/:id` takes the name, days, time zone, `paused` and current revision. Earlier schedules remain available to interpret past check-ins.

`PUT /task-habits/:id/completion` sets `completed` for one scheduled `date` through the caller's local today. Include the time zone and schedule revision. The operation is idempotent and returns the updated habit. `DELETE /task-habits/:id` requires the revision and removes its history. Stale revisions return 409.

### Task templates

Apply `0143_task_templates.sql` before deploying `cookie-web-tasks`. The authenticated `/task-templates` routes store an ordered outline per template and owner. GET lists summaries, GET by ID reads an outline, POST saves a new one, and PATCH and DELETE by ID require the current revision. POST `/task-templates/capture` accepts selected task IDs and returns editable steps including descendants without writing data.

POST `/task-templates/:id/apply` accepts the revision, a destination `projectId` (null for Inbox) and a local `startDate` for dated steps. It validates ownership and creates the group and any missing labels in one transaction. Each step belongs to the nearest preceding task one level up. The response includes the created root IDs and total row count. Only committed roots enter the search sync queue. Stale revisions return 409.

### Task recurrence

Apply migration `0066_task_items_recurrence.sql` before deploying
`cookie-web-tasks`. POST/PATCH `/task-items` accepts a nullable `recurrence`
string: `every Monday`, `every 2nd Tuesday` (monthly), `every last Friday`,
`every N days`, or `every N weeks` (N = 1–365), plus `daily`/`weekly` aliases.
Responses include the normalized `recurrence` and date-only `dueDate`.
When setting recurrence, send `today: YYYY-MM-DD` if there is no due date.

Completing a recurring occurrence requires `completed: true`, the caller's local
`today`, and `expectedDueDate` matching the displayed occurrence. It advances the
same task to the next future date, preserves interval cadence, resets its Today
rank, and leaves it incomplete. A stale/concurrent update returns 409. Save date
or recurrence edits separately before completing. Clearing `dueDate` clears
recurrence; setting `recurrence: null` alone preserves the date. Subtask states
are preserved and no separate occurrence history is recorded.

### Natural-language task quick add

Apply migration `0067_task_items_time_and_labels.sql` before
deploying `cookie-web-tasks`. `POST /task-items/interpret` accepts `{ text,
timeZone }` and returns a task draft. The Worker extracts `p1`–`p4`,
`#Project`, and `@label` deterministically, matches only an existing project
owned by the caller, and uses the OpenAI Responses API for title, date, local
time, description, and recurrence, with `reasoning.effort` set to `none` on a
reasoning model so reasoning cannot use up the small output allowance.
Interpretation shares the Postgres-backed `ai` quota and allows 10 requests per
user per minute.

POST/PATCH `/task-items` accepts `dueTime` as 24-hour `HH:MM`, its IANA
`timeZone`, and up to 20 labels. The response returns the same fields. Clearing
the due date also clears its time and zone. `OPENAI_API_KEY` is synchronized to
this Worker by the deploy workflow; without it the interpretation endpoint
returns a message directing the client to Advanced entry.

## Review-fix rollout

Apply migration `0127_scheduled_send_retries.sql` before deploying the send
Worker. The clock drains overdue batches at five-second intervals. Each
mailbox gets one turn before a second message from the same mailbox.
Minute quota deferrals become eligible at the next minute boundary. Other
retries wait 15 minutes. The original scheduled time stays visible.

Apply migration `0070_scheduled_send_requests.sql` before deploying
`cookie-web-send`. The optional `requestId` on a scheduled send now returns the
original row for an identical retry and HTTP 409 for different content under the
same id. Keep the restored `0066`–`0069` migration files in fresh-database setup;
already-recorded migrations must be skipped.

Deploy the updated `cookie-web-drafts` Worker before Web. `GET /drafts?view=summary`
returns preview text and attachment counts for the list; `GET /drafts/:id` loads
the full body and attachments when opened. Plain `GET /drafts` preserves the full
response for existing clients.

### AI Task plans

`POST /task-items/generate` accepts `{ text, timeZone, dueDate?, generateSubtasks? }`
(text up to 1000 characters). The optional boolean `generateSubtasks` defaults
to true. Set it to false to generate and save only a title and description for
the parent task. The response then includes `subtasks: []`. It uses the existing authenticated AI quota and
`OPENAI_API_KEY` to generate a title, description, and zero to eight useful
subtasks, with `reasoning.effort` set to `low` on a reasoning model, which its
larger output allowance leaves room for. The parent and children are saved
together in one transaction in Inbox; the response is `{ item, subtasks }` with status 201. Search indexing
follows the commit. The model never dates a plan; an optional `dueDate`
(`YYYY-MM-DD`) from the caller is set on the parent only, and a malformed one is
refused with a 400 before any AI request is made. Cookie Web sends
`9999-12-31`, its Someday date, so a generated task starts out on Someday.
Generation failures do not save tasks. The existing `/task-items/interpret`
quick-add parser remains available for explicit scheduling and shortcuts.

GitHub news defaults to all fetched daily top repositories in source order. The `users.prefs.personaliseGithub` boolean opts into interest-based ranking and selection; absent or false disables it without changing Product Hunt interests. Cookie-Web edits it through GET/PUT `/tasks/interests`, and the next Today refresh or scheduled run applies it.

New inbound emails are included in the inbox and unread badge only once `message_ai.status` is `completed`. Classification commits a message update that triggers the existing realtime refresh; pending or failed enrichment stays hidden until recovery succeeds. Sent-mail follow-up reminders remain eligible without inbound classification.

### Document AI chat

`POST /document-chat` on `cookie-web-ai` accepts `{ instruction, document, history, includeFiles? }`, with `document` either null or the current `{ id, title, blocks, tabs? }` snapshot. When `tabs` names more than one tab, the model reads every tab; proposals still apply to `blocks`, the tab being edited. Auth0 authentication, document ownership, CORS and the shared AI quota apply. The default model is `gpt-6.1-sol` with medium reasoning; `OPENAI_DOCUMENT_CHAT_MODEL` overrides it independently of other AI features ([model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol)).

Responses contain a conversational reply and optionally a reviewable title/block proposal. The Worker never writes documents: Cookie-Web applies accepted proposals through normal autosave, refuses stale suggestions, and preserves existing non-text blocks exactly. Model content is escaped before conversion into Editor.js text blocks. Requests include the editor's live draft and up to 12 chat messages. Requests use `store: false` at OpenAI.

With `includeFiles: true`, the Worker checks the first six unique references in the current draft after verifying document ownership and quota. It checks `document_images` and `document_files` for the caller before reading the stored files. Supported images, PDFs, Office files and UTF-8 text go to the model with block references. The aggregate cap is 6 MiB including at most 100,000 bytes of text. The response reports `sources` and `moreFilesSkipped` when applicable. File content is excluded by default for clients that omit the flag. All Document AI turns, including follow-ups that may quote an upload, ask AI Gateway to [exclude log payloads](https://developers.cloudflare.com/ai-gateway/observability/logging/) and [skip the cache](https://developers.cloudflare.com/ai-gateway/features/caching/).

Deploy `cookie-web-tasks` to retain relative `/documents/file/<uuid>` links in editor HTML and `cookie-web-ai` to read them before releasing the browser changes. The AI Worker uses the existing `cookie-files` bucket. No database migration is needed.

The route accepts bodies up to 1 MiB; each full draft is limited to 250,000 characters and 500 blocks per tab, instructions to 8,000 characters, and history entries to 16,000 characters. Oversized drafts are rejected rather than truncated. OpenAI has a 90-second deadline and 16,000 output-token limit; incomplete responses are rejected without applying changes.

## Task activity and progress

Apply migration `0097_task_activity.sql` before deploying
`cookie-web-tasks`, then deploy the web client. The database trigger records
creation, edits, completion, reopening and deletion atomically, including writes
from sync and cascades. The Worker stamps recurring completions while advancing
the next occurrence. Existing tasks contribute their known creation and current
completion timestamps; earlier edits and deleted tasks cannot be reconstructed.
Migration `0117_task_activity_ignore_position.sql` stops recording changes to
`position` or `today_position` alone, so reordering a list (by hand or by a
Todoist sync) adds no entries; earlier reorder entries remain. No Worker change
depends on it.

Authenticated endpoints, always scoped to the caller:

- `GET /task-activity?task=<uuid>&after=<cursor>`: newest-first timeline, 50 per
  page. Omit `task` for all history; use `completed=true` for completion history.
  Entries retain a task title and ID after deletion; `taskExists` indicates
  whether the client can open the task. Cursors preserve timestamp microseconds.
- `GET /task-progress?timeZone=Europe%2FLondon`: today's and this week's completion
  counts plus saved goals. The zone defaults to UTC and is validated against
  Postgres. Calendar days and Monday–Sunday weeks respect DST. Counts include
  recurring completion events; reopening/deleting does not erase completions.
- `PUT /task-goals` with `{ "daily": 5, "weekly": 25 }`: replace the caller's
  goals. Both must be integers from 0 to 10000; zero disables a goal.

History is retained until account deletion. The tables have RLS enabled and no
browser-role grants; clients cannot insert or edit activity directly.

### Estimated task duration

Task create and update accept `durationMinutes`: an integer from 1 to 1440, or
`null` to clear the estimate. Omitting it on update preserves the current value.
It does not require a due date or time. List, detail, and calendar responses
include the nullable estimate. Timed calendar tasks use this many minutes; the
web client retains its 30-minute default when the estimate is absent. Dividers
cannot store an estimate.

Apply migration `0098_task_duration.sql` before deploying
`cookie-web-tasks`, then deploy the web client.

### Project favorites

`GET /projects` includes `taskCount`: the number of unfinished top-level tasks
directly in each owned project, excluding dividers and tasks in nested projects.
Project update responses include the live count; new project responses return
zero. The web sidebar uses this count independently of task pagination. Deploy
the updated task Worker before the web client; this count needs no migration.

In Tasks, hover over a project and open its **…** menu, then choose **Add to
favorites**. Favorites appear above My Projects and remain in the project tree.
The same menu offers **Remove from favorites**. Favorites are saved per owned
project and are available across devices, including nested projects whose parents
are collapsed.

Apply migration `0099_project_favorites.sql` before the task Worker,
then the web client. `GET /projects` and project write responses include the
boolean `isFavorite`; `PATCH /projects` accepts it to add or remove a favorite.

### Application metrics

Every Worker emits `worker.invocations` (counter) and `worker.duration`
(distribution, milliseconds) through the existing `SENTRY_DSN`. The wrapper runs
inside `withSentry`, so the SDK flushes metrics with the invocation. Metrics are
available by default in the installed Sentry v11 SDK; no dependency upgrade or
additional secret is required. They are independent of trace and console-log
sampling.

Filter by `service`, `trigger` (`fetch`, `scheduled`, `email`, or `queue`),
`outcome`, and HTTP `status` where applicable. HTTP 5xx responses and thrown
exceptions have outcome `error`; other returned responses have outcome `success`
(use status to distinguish 4xx). Durations measure handler completion, not stream
consumption or detached `waitUntil` work. A caught background failure still uses
existing error reporting. Shared `beforeSendMetric` filtering admits only these
metric names, fixed attributes, and SDK environment/release labels so dashboard
filters work, excluding request URLs, user identity, email
content, arbitrary SDK context, and secrets.

After deployment, invoke each service and check these names in Sentry's
Application Metrics view. Local runs with a DSN can emit metrics; leave
`SENTRY_DSN` unset locally to avoid mixing development traffic with production.
Dashboard ingestion requires authenticated Sentry access and is not verified by CI.
When investigating missing metrics from older releases, clear the environment
filter: those releases stripped the SDK environment/release labels. Successful
envelope responses verify transport acceptance, not dashboard visibility.

### Response times

Every Worker except `blog-email-publish` binds the Workers Analytics Engine
dataset `cookie_response_times` as `RESPONSE_METRICS` in its `wrangler.jsonc`. The Workers with an HTTP
handler wrap it in `withResponseMetrics`
([`shared/responseMetrics.js`](shared/responseMetrics.js)), which writes one data
point per request:

| Column    | Value                                                                    |
| --------- | ------------------------------------------------------------------------ |
| `index1`  | Worker name                                                              |
| `blob1`   | Worker name                                                              |
| `blob2`   | HTTP method                                                              |
| `blob3`   | Route template, such as `/messages/{id}`; never an identifier or a query |
| `double1` | Elapsed milliseconds until the handler returned                          |
| `double2` | HTTP status; `500` when the handler threw, which is what the client gets |

Nothing else is recorded, and a failed write never changes the response.
`mail-app-ingest` only has `email`, `queue` and `scheduled` triggers, so it binds the
dataset but writes nothing. Rows written before the method and route were
added have empty `blob2` and `blob3`.

Health probes are a large share of every Worker's requests (a floor of about
290 a day on each in November 2026), and a probe or a preflight does no I/O, so
it records 0 ms. Leave both out of any latency or availability figure, or it
mostly measures the probe:

```sql
SELECT index1 AS service,
       COUNT(*) AS requests,
       quantileWeighted(0.95, double1, sampleInterval) AS p95_ms
FROM events.analyticsEngine.cookie_response_times
WHERE accountTag = '<ACCOUNT_ID>'
  AND timestamp >= NOW() - INTERVAL '1' DAY
  AND blob3 != '/health' AND blob2 != 'OPTIONS'
GROUP BY index1
```

Send it as the body of `POST https://api.cloudflare.com/client/v4/analytics/sql`.
Analytics Engine is included in the Workers free plan.

### Query timings

Every Worker with a response-time binding also binds the dataset
`cookie_sql_queries` as `SQL_METRICS`, except `scheduled-send-flusher`, which has
no database; `blog-email-publish` has no HTTP handler and no database, so it
binds neither.
`withSqlMetrics` ([`shared/sqlMetrics.js`](shared/sqlMetrics.js)) opens a scope
for each `fetch`, `scheduled`, `email` and `queue` invocation, and the client
`createSql` returns writes one data point per query inside it
([`shared/db-tracing.js`](shared/db-tracing.js)). Unlike the query spans, this
does not depend on trace sampling: every query of every invocation is timed.

| Column    | Value                                                                                    |
| --------- | ---------------------------------------------------------------------------------------- |
| `index1`  | Worker name                                                                              |
| `blob1`   | Worker name                                                                              |
| `blob2`   | What ran it: `GET /messages/{id}`, `scheduled */15 * * * *`, `email`, `queue` or `alarm` |
| `blob3`   | Operation: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `WITH`, or `postgresql` when unknown  |
| `blob4`   | Statement fingerprint, eight hex digits                                                  |
| `blob5`   | `ok`, or the SQLSTATE or driver code the query failed with                               |
| `double1` | Milliseconds the caller waited: Hyperdrive, the network and the database together        |
| `double2` | Rows returned or affected; `0` on failure                                                |

The fingerprint is a hash of the statement's static text with whitespace
collapsed, so the same statement has the same fingerprint for every set of
parameters and every length of value list, and nothing of the statement can be
read back from it. Query text, parameters and table names are never recorded.
To find the statement behind a fingerprint, start from its `blob2` (the route or
schedule that ran it) and `blob3`; in a sampled trace the query span carries
the same value as `cookie.db.query.fingerprint`. `BEGIN` and `COMMIT` issued by
`sql.begin` are the driver's own and are not recorded.

Analytics Engine accepts 250 data points per invocation, so recording stops
after 200 queries in one invocation; a long sweep is described by its first 200. `ScheduledSendClock` opens the scope itself for its alarm, which starts
outside the wrapped handlers. Under Vitest the dataset is
not bound and the database client is left untouched.

The slowest statements of the last day, and how often each failed:

```sql
SELECT blob1 AS service, blob2 AS entry, blob3 AS operation, blob4 AS fingerprint,
       COUNT(*) AS queries,
       quantileWeighted(0.95, double1, sampleInterval) AS p95_ms
FROM events.analyticsEngine.cookie_sql_queries
WHERE accountTag = '<ACCOUNT_ID>'
  AND timestamp >= NOW() - INTERVAL '1' DAY
GROUP BY blob1, blob2, blob3, blob4
ORDER BY p95_ms DESC
LIMIT 20
```

Add `AND blob5 != 'ok'` and group by `blob5` for failures by SQLSTATE.
