# Cookie Worker runbook

This runbook covers every Worker: how a change reaches production, deploying, checking a deploy, and rolling back. `workers/manifest.json` lists the Workers; the `Deploy` workflow reads it. The sections on inbound mail, search, AI enrichment and the health checks describe `mail-app-ingest` and the Workers named in them.

## How a change reaches production

Merging to `main` does not deploy a Worker. A merge starts the first two steps below; the third is yours.

1. `Lint and Test` runs on the push to `main`.
2. When that run passes, `Migrate Database` applies the migrations production has not recorded yet (see [Preconditions](#preconditions)).
3. Nothing is deployed until you run the `Deploy` workflow by hand (see [Deploy](#deploy)). Until then production runs the code of the last deploy.

## Preconditions

Apply pending migrations (`migrations/`, see the README's "Database migrations") before deploying Worker changes that depend on them. AI enrichment requires migrations `0010` and `0011`. The `Deploy` workflow enforces this: its first step fails, before any Worker is deployed, when a `migrations/*.sql` file in the deployed commit is not recorded in production's `schema_migrations`. Wait for `Migrate Database` to finish for that commit (it runs after `Lint and Test` passes on `main`), then run `Deploy` again.

- A failed or cancelled `Lint and Test` run on `main` leaves that commit's migrations unapplied: `Migrate Database` shows as skipped, and `Deploy` refuses until a later push passes or the failed run is re-run and passes.
- Only a push run of `Lint and Test` triggers `Migrate Database`. Re-running the push run does; dispatching `Lint and Test` by hand on `main` does not. To apply migrations without a new push, dispatch `Migrate Database` on a `main` commit whose CI passed.

### Schema changes: expand, then contract

Migrations and Worker deploys are separate steps, and Workers are deployed one at a time, so for a while production runs a mix of old and new code against one schema. Every schema change is therefore split in two:

1. **Expand.** The migration only adds: new tables, new nullable or defaulted columns, new indexes, widened constraints. Code written for the old schema keeps working against it. Merge it and let `Migrate Database` apply it before deploying any Worker that uses the new schema. Code that ships with or after it relies on the new schema directly: no `42P01` / `42703` fallbacks for "migration not applied yet", since `Deploy` refuses to run ahead of the schema.
2. **Contract.** Dropping or renaming a table or column, tightening a constraint, or removing a value a reader still expects goes in a later migration, merged only after every Worker (and Cookie-Web and Cookie-iOS, which share the schema) that read the old shape has been deployed without it. A rename is an add, a backfill, a deploy of the readers, and then a drop.

A change that cannot be split this way needs a short maintenance window and a note in its pull request saying so.

For `mail-app-ingest`, confirm the Worker has its email route, Hyperdrive and `FILES` bucket bindings, required variables, and the `OPENAI_API_KEY`, `SENTRY_DSN` and `MEILISEARCH_API_KEY` secrets.

Every Worker reports to the same Sentry project and takes the same `SENTRY_DSN` secret; the `Deploy` workflow synchronizes it for each of them. Errors are separated by their `service` tag (the Worker name), and on Workers with more than one trigger by a `trigger` tag (`scheduled` or `http`).

## Deploy

`Deploy` is the only way a Worker reaches production, and it only runs when started by hand (`workflow_dispatch`). Run it in GitHub Actions (Actions → Deploy → Run workflow, or `gh workflow run deploy.yml -f worker=<name|all>`). Runs share one concurrency group, so a second run waits for the first. It validates the commit first (lint, knip, types, typecheck, `test:db`, a dry run of every Worker), refuses to start while a migration in the commit is unapplied, then runs `node scripts/deploy.mjs`, which reads `workers/manifest.json`. For each Worker it:

1. synchronizes only the secrets that Worker's manifest entry lists (`wrangler secret bulk`; a listed secret with no GitHub value fails that Worker);
2. deploys with the commit as the version tag (first 12 characters of the SHA) and message (full SHA and run ID);
3. checks its `/health` (5 tries, 5 s timeout, 3 s apart) when the manifest gives one; cron- and email-only Workers have none. An unhealthy Worker is marked failed. It is not rolled back automatically.

**One Worker.** Enter its directory name as `worker`. The selected Worker is dry-run again before deploying.

**All Workers.** Keep the default `all`. Workers deploy in manifest tier order: the tier-1 `cookie-web-*` API Workers, then tier 2 (`cookie-web-automations`, `cookie-mcp`, which bind tier-1 `Internal` entrypoints), then tier 3 (mail, blog and cron Workers). A failed Worker does not stop the run: the rest still deploy, except Workers that bind an entrypoint of one that failed, which are skipped. The job summary lists every Worker as ok, FAILED or skipped, and the run fails if any is not ok. Re-run `Deploy` for just the failed and skipped Workers once the cause is fixed.

**Check real traffic before deploying the rest.** A passing `/health` check and a green CI run do not show that a Worker can reach the database. `/health` answers `{"status":"ok"}` before authentication and before any database work, and the database tests connect straight to a local Postgres, not through Hyperdrive. On 2026-12-17 both stayed green while every database request hung (see [postgres.js must stay on v3](#postgresjs-must-stay-on-v3)). When a change touches a dependency, `shared/` code or the database client, deploy one Worker on its own first and look at what its real requests do before deploying the others:

- Use the part of Cookie that Worker serves, signed in, and confirm the requests complete with the data you expect.
- In the Cloudflare dashboard, open the Worker's observability: its logs, and Workers Issues, which groups uncaught exceptions, failed invocations, `5xx` responses and error-level logs (Issues is off for `cookie-web-calendar`). Look for errors and for invocations that were cancelled or timed out.
- In Sentry, filter by the `service` tag for new errors.

Deploy the rest only when that Worker is clean. At the first hang, roll it back (see [Rollback](#rollback)).

**after_rollback.** Tick it (`-f after_rollback=true` from `gh`) on the first deploy of a Worker after it was rolled back (see [Rollback](#rollback)). Cloudflare will not change secrets while a Worker's newest version is not the live one, so with it the Worker's code is deployed first, with the secrets it already has, then the secrets are synchronized and it is deployed again. It applies to a single Worker only: with `all` it is ignored with a warning, so deploy each rolled-back Worker on its own first. Without it the Worker fails at "secret sync failed".

Adding or renaming a Worker means adding its `workers/manifest.json` entry (and any new GitHub secret to the deploy step's `env` in `deploy.yml`); `test/repository/manifest.test.js` fails until the manifest, the Worker directories and the workflow agree. `workers/workers.json` (Worker name → public base URL) is generated from the manifest with `node scripts/deploy.mjs urls --write` for checking Cookie-Web's `src/lib/apiWorkers.js` against.

For local validation before deployment:

```bash
npm ci
npm run lint
npm run knip
npm run types -- --all --check
npm run typecheck
npm run test:db                         # needs Docker; plain `npm test` skips the database suites
npm run dry-run -- --all
node scripts/deploy.mjs all --dry-run   # the manifest-driven path, with version tags
```

## Verify production

### Any Worker

- The `Deploy` run's job summary lists every Worker as ok, FAILED or skipped. A Worker marked FAILED with "deployed, but ... unhealthy" is live on the new version: its code was published and its `/health` did not answer.
- `npx wrangler versions list --config workers/<worker>/wrangler.jsonc` shows the newest version tagged with the first 12 characters of the commit that was deployed.
- `/health` reports the live commit: `curl -s https://tasks-api.infinitywave.online/health`. After a rollback it is the older one, and Cookie-Web does not release while that is older than the commit it needs.
- A healthy `/health` is not enough. Check the Worker's real requests as described under [Deploy](#deploy), "Check real traffic before deploying the rest".

### Inbound mail (`mail-app-ingest`)

Send a message from an external account to the configured Cloudflare Email Routing address. Verify:

- The message arrives at `FORWARD_TO`.
- A row appears in `messages`, and Worker logs contain a `stored` event.
- Attachment rows carry a `mail-attachments/…` object key in `blob_url` and download successfully in Cookie Web.
- An `ai_enriched` event is written after classification completes.
- `message_ai.status` becomes `completed`.
- Suggested tags appear in Cookie Web.
- Spam above the threshold appears in the hidden Spam folder, not the inbox.
- Spam and blocked mail older than the owner's retention (default 30 days, Settings → Spam) is soft-deleted by the ingest cron; a `spam_purged` event with the total (`deleted`) and how much of it was blocked mail (`blocked`) is logged on ticks that delete anything.
- Short-lived mail past its owner's Email Expiry setting is soft-deleted by the same cron; an `expired_mail_purged` event with the count (`deleted`) is logged on ticks that delete anything, and `expired_mail_purge_failed` when the sweep cannot run. Mail is deleted no sooner than a day after a sweep first found it due to expire, so the first deletions come a day after a type is switched on at the earliest. Pressing **Keep** on a deleted message brings it back; otherwise restore one by hand with `UPDATE messages SET is_deleted = false, is_kept = true, search_indexed_at = NULL WHERE id = …`.
- Drafts that are not starred are deleted by the same cron 30 days after their last save; a `drafts_purged` event with the count (`deleted`) is logged on ticks that delete anything, and `draft_purge_failed` when the sweep cannot run.
- A scheduled or manually triggered recovery emits `ai_recovery_complete`.

Check Sentry for errors tagged with the Worker environment and processing stage.

## Search relevance

Ordinary mail searches include archived (Done) mail and exclude deleted mail;
explicit `in:` operators retain their folder-specific filters. The messages
index uses `sent_at:desc` only after textual ranking rules, one typo from six
characters and two from twelve, with no typo tolerance on addresses or numbers.
Text queries apply a 0.5 ranking-score floor; filter-only queries do not.
These settings are defined in `shared/meili/messages.js`. For ranking-only
changes, PATCH only `rankingRules` and `typoTolerance` on the existing index,
wait for the settings task to succeed, and read the settings back. No document
upload or embedder change is required; preserve unrelated index settings.

## AI enrichment and recovery

`data-enricher` builds inbox triage and the news round-up and checks
commitments. It has no cron: its schedule is
the AI Today Refresh automation in `cookie-web-automations` (changed under
Automations, in the automation's Settings), whose runs reach it through
`cookie-web-tasks` as
`POST /run?phase=today&scheduled=1`. A scheduled run leaves the news round-up
alone when it has already been built that day. Authenticated `POST /run` and
`?phase=today` run all three phases immediately; the legacy `?phase=digest`
alias rebuilds triage alone. When
diagnosing runs, read the automation's entries under Automations, Recent
activity (or `automation_runs`) for whether a run started, and `triage_built`,
`news_built`, `news_skipped` (with its `reason`) and `phase_failed` in this
Worker's logs for what it did.
No per-email task extraction runs; extracted tasks stored earlier remain
readable.

News picks are a run of their own: `POST /run?phase=news_picks`, started by the
News Picks automation through `cookie-web-tasks`' `POST /tasks/news-picks/refresh`.
The automation's entry says how many stories it picked, or which step failed.
This Worker logs `picks_built` with the story count and failed sources,
`picks_source_failed` for each source it could not read, and
`picks_summaries_failed` when the stories were kept with their feed
descriptions. A failed run keeps the last picks, which disappear from The World
Today once they are 26 hours old. Use Run now to try again.

The separate `mail-app-ingest` classification and recovery flow:

After forwarding succeeds, the Worker starts best-effort enrichment with a fresh database client. Enrichment is AI classification only; search indexing is a separate best-effort write to Meilisearch.

The Worker also sends every stored message's id to the `mail-ai-retry` queue with a 60-second delay, and consumes that queue itself. A message that is already sorted needs nothing. One still `pending` or `failed` is sorted then, and tried once more 4 minutes later if that fails. Each check logs `ai_retry` with its `attempt` and an `outcome`: `finished` (nothing to do, the usual one), `done`, `deferred` (the daily AI budget is spent), `busy` (another run touched it in the last 30 seconds) or `failed`. `ai_retry_enqueue_failed` means the check could not be queued. There is no dead-letter queue: `message_ai` records what is unfinished. `npx wrangler queues info mail-ai-retry` shows the queue and its consumer.

The scheduled handler runs every 15 minutes and takes what is left. It retries up to ten `pending` or `failed` rows older than two minutes. Neither it nor the queue sorts mail the user has deleted; restoring the message makes it eligible again. A message is given up on after five failures, queue tries included, not counting those where OpenAI turned away every request (`401`, `429`, `5xx`): those are retried until it answers.

## Search indexing

A message's search document is kept current by marking and sweeping. Any handler that changes an indexed field — flags, labels, the spam verdict — sets `messages.search_indexed_at` back to NULL in the same statement or transaction, then fires a best-effort sync that waits for Meilisearch task success (up to 20 seconds). Matching row versions are stamped; superseded writes clear the watermark so an older index write cannot hide drift. Document and task saves schedule indexing after the response using a separate connection. A row whose sync never landed keeps its NULL and is repaired later.

The same 15-minute cron that recovers enrichment also sweeps up to 200 such rows. Its log events are `search_drift_swept` (with `selected`, `indexed` and `failed` counts — check `failed`, not just the presence of the line), `search_drift_sweep_failed`, and `search_drift_sweep_misconfigured`. A non-zero `failed` also raises a handled exception in Sentry under the `search_drift_sweep` operation.

Each tick also lists up to 200 message ids from Meilisearch (the document and task ticks list up to 25) and deletes any whose database row is already gone. Soft-deleted mail still has a row, so its search document stays. The log event is `search_orphans_swept` with `examined` and `deleted` counts; a failed pass is `search_orphans_sweep_failed`. A lookup that cannot confirm a row is gone leaves the index unchanged.

Two workflows back this up: `search-drift-repair.yml` reindexes drifted rows from CI, and `search-reindex.yml` rebuilds an index from scratch. The workflow drains oldest-first while the in-Worker sweep takes newest-first, so recent mail becomes searchable quickly and a large backlog still drains from the tail.

### Search health

Each sweep also measures what it left behind, so an index cannot rot while every tick reports success. The message sweep's `search_drift_swept` line carries `backlog`, the number of messages still unstamped after the tick; the workspace sweep's `workspace_search_drift_swept` line carries `backlog` and `backlog_age_seconds` per target, the count and the age of the oldest unindexed change (for a task, the newer of its own edit and its latest sub-task edit). Past a threshold, the tick raises an error-level Sentry message under the `search_health` operation with a fixed fingerprint per condition, so repeats stay one issue:

| Condition                                 | Fingerprint                           | Raised when                                                                                                                                                                                                                                                            | Tunable                                                   |
| ----------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Message repair is falling behind          | `messages-backlog`                    | More unstamped messages remain after a tick than the sweep drains in an hour (five ticks of 200)                                                                                                                                                                       | `SEARCH_BACKLOG_MAX_ROWS` (default 1000)                  |
| Document or task repair is falling behind | `documents-stale`, `task_items-stale` | The oldest unindexed change is older than the threshold after a tick, so four oldest-first ticks have passed it over                                                                                                                                                   | `SEARCH_STALE_MAX_MINUTES` (default 60)                   |
| Meilisearch failed indexing tasks         | `meili-task-failures`                 | Meilisearch reports tasks with status `failed` enqueued in the last 15 minutes: a document it cannot index, or an embedder call OpenAI refused. Logged as `meili_tasks_failed` with the count and one sample's index, type, error code and task uid, never its details | None; a failing lookup is a `meili_tasks_check` exception |

The task check runs on the workspace tick, which has its own subrequest budget. Writers that do not wait for their task (mail ingest's first push) never learn of a failed task, and the sweeps only see the row stay unstamped, so this check is where an embedder outage first shows. When it fires, read the failed task's error in Meilisearch (`GET /tasks?statuses=failed`) with the reindex key and fix the source row or the index settings before replaying the repair.

The same measurements reach Honeycomb on the cron's trace as `cookie.search.<index>.backlog`, `cookie.search.<index>.backlog_age_seconds` and `cookie.search.failed_tasks`.

### Search requests in Honeycomb and Sentry

`cookie-web-search` (and the document search in `cookie-web-tasks`) describe each request on its trace span with `cookie.search.*` attributes: `scope` (`mail`, `all`, `documents`, `tasks`, `ask`), `federated`, `mode` (`hybrid` or `keyword`), `has_text`, `filters` (operator count), `legs` (the indexes queried), `hits`, `hydrated`, `estimated_total`, `verified` and `verified_batches`, and `outcome` (`ok`, `empty_query`, `skipped`, `invalid`, `meili_transient`, `meili_rejected`). Query text never reaches the trace. Hits that did not hydrate from Postgres are stale index entries; zero hits on a hybrid query is a relevance question, not an availability one. The response's `Server-Timing` header splits `meili` (retrieval) from `hydrate` (Postgres) alongside the existing `total`.

A Meilisearch failure returns 503 and is reported to Sentry on its first occurrence rather than only as a sampled log line: `meili_search_transient` for a gateway answer from the tunnel (502-504, 520-530, or the SDK's disguised parse error) and `meili_search_rejected` for a verdict from Meilisearch itself, such as a filter on an attribute the index does not declare filterable. The two stay separate issues because they need different fixes; the `extra` carries `scope` and `mode`. The structured log lines (`message_search_meili_failed`, `federated_search_meili_failed`, `document_search_meili_failed`) now carry `transient` as well.

### Where Meilisearch runs

Since 2026-10-28 the Meilisearch instance behind `meilisearch.infinitywave.online` runs on the Oracle Cloud Always Free VM in Amsterdam that also hosts the agent workspace, not on the home server. It is a Docker Compose stack in `/home/ubuntu/meilisearch` on that VM: a pinned `getmeili/meilisearch` container bound to localhost, plus a `cloudflared` sidecar that runs the locally managed tunnel `cookie-meilisearch` (configured in `cloudflared/config.yml` there, not in the Zero Trust dashboard). The master key is in that directory's `.env`; the Workers' runtime key (`cookie-workers`: search, document add and delete, task polling), the reindex key (`cookie-reindex`: index, settings, document and task management) and the chat key (`cookie-chat`, see Assistant chat below) are in `.keys`. All three files are owner-readable only.

Search returns 503 whenever this instance is unreachable, and the vectors exist only in Meilisearch, so a new or restored instance needs `search-reindex.yml` with target `all`. Oracle reclaims idle Always Free instances; if the VM disappears, search goes with it. To move the index elsewhere, point the CNAME `meilisearch.infinitywave.online` at the new tunnel, rotate `MEILISEARCH_API_KEY` on the five Workers that use it (`cookie-web-search`, `cookie-web-send`, `cookie-web-messages`, `cookie-web-tasks`, `mail-app-ingest`) and in GitHub, rotate `MEILISEARCH_REINDEX_KEY` and `MEILISEARCH_CHAT_API_KEY` in GitHub (the chat key's uid is pinned in `cookie-web-search`'s vars, so create the new key with the same uid or change both), re-enable `chatCompletions`, then reindex.

### Assistant chat

The assistant drawer in Cookie-Web talks to `POST /chat` on `cookie-web-search`, which hands the conversation to Meilisearch's conversational search (`/chats/cookie/chat/completions`, experimental feature `chatCompletions`, enabled on 2026-11-07). Meilisearch gives the model one search tool over `messages`, `documents` and `task_items`, runs the searches itself with each index's `chat` settings (`shared/meili/*.js`: a description for the model, the Liquid template a hit is rendered with, hybrid search with five hits per search), and calls OpenAI through the same AI Gateway as the Workers.

Three things make it work and are where to look when it answers 503:

- **The chat key.** `cookie-chat` (uid `4f1c6b5e-0003-4000-8000-000000000003`, actions `search`, `chatCompletions`, `chatsSettings.update`, all indexes because `chatsSettings.update` is a global action) is the `MEILISEARCH_CHAT_API_KEY` secret of `cookie-web-search` and sits in `.keys` on the VM beside the other two. The Worker never sends it to Meilisearch for a chat: it signs a five-minute tenant token per request whose search rules pin every index to `user_id = <owner>` (and mail to `is_deleted = false`), and Meilisearch applies those rules to every search the model makes. A tenant token names its parent key by uid, which is the `MEILISEARCH_CHAT_API_KEY_UID` var.
- **The workspace.** `PATCH /chats/cookie/settings` (provider, OpenAI key, gateway URL, system prompt) is pushed by the Worker itself once per isolate from `workspaceSettings` in `src/chat.js` (the prompts themselves are in `src/chatPrompts.js`, with the model failures each line answers), so the prompt lives in the repo and the OpenAI key is the one secret every Worker already holds. A `chat_not_found` or `feature_not_enabled` answer makes the Worker push again on the next request; if the feature flag was lost (a rebuilt instance), re-enable it with the master key: `PATCH /experimental-features {"chatCompletions": true}`.
- **The index chat settings.** `configureIndex` sends them with the rest of an index's settings, so a reindex restores them; to change only them, PATCH `/indexes/<index>/settings/chat` with the descriptor's `chat` object and wait for the task, as with ranking changes above. The templates read `sent_date` (mail) and `updated_date` (documents, tasks), display-only twins of the epoch fields added on 2026-11-07 because Liquid cannot format an integer as a date; rows indexed before that show an empty time until the next reindex.

Structured logs: `chat_upstream_rejected` (status and Meilisearch error code) and `chat_upstream_error` (an error event inside the stream, usually the provider). Sentry: `meili_chat_failed` (could not reach Meilisearch or push the workspace) and `meili_chat_rejected` (Meilisearch answered with an error, `extra.code`). Each chat spends one unit of the shared `ai` quota (10 per minute per user), like `/ask`. A conversation is refused with 400 past 40 messages, a question past 4,000 characters, or an assistant answer or tool result past 20,000.

`cookie-web-send` owns sending and starts background indexing on its own connection. Cookie-Web and Cookie-iOS call it directly; Cookie-Web no longer has a send function on Vercel. Scheduled and immediate sends share follow-up reminder handling.

AI failures do not block forwarding or storage. Inspect the OpenAI response, rate limits, secret configuration, database connectivity, and migration state.

## Email routing

Cloudflare Email Routing must target this Worker for the intended recipient address, or send everything to it through the catch-all rule. The Worker does not check the envelope recipient. It stores each message for the user whose `users.email` equals `OWNER_EMAIL`; if no user matches, storage fails, the message is not forwarded, and the sending MTA retries it.

If messages are not stored, confirm the exact recipient address, Hyperdrive project, and current database schema. Messages over the 10 MiB parse cap, with too many MIME boundary lines, or that the parser cannot read at all are forwarded once without being stored and the delivery is accepted; every other message is forwarded only after its storage commits. An unreadable message is logged as `store_skipped_parse_failed` and reported to Sentry under the `parse` operation; Cookie holds no copy, but the `FORWARD_TO` mailbox has the original.

After a message is stored (or its existing copy is confirmed), an explicit
Cloudflare `permanent error (5xx)` forwarding refusal is logged as
`forward_failed_permanent` and reported to Sentry, but the inbound delivery is
accepted. Replaying the same message cannot repair a permanent Gmail rejection.
The copy remains available in Cookie; this does not mean Gmail received it.
Three refusals are the sender's doing and are logged without a Sentry report: a
sender that failed authentication (`non-authenticated emails cannot be
forwarded`), Gmail refusing the copy as spam (`550 5.7.1 ... likely
unsolicited mail`), and Gmail refusing it under the sender's DMARC policy
(`550 5.7.26 Unauthenticated email from ...`). To see how often Gmail refuses mail, filter the Worker
logs for `forward_failed_permanent`.
Transient SMTP failures and unknown failures still propagate for MTA retry. If
no stored copy exists, even a permanent forwarding refusal propagates so the
Worker does not silently accept mail it has neither stored nor forwarded.

Mail that the `FORWARD_TO` mailbox itself auto-forwarded (envelope sender
`<account>+caf_=<recipient>@<domain>`) is never sent back to it: that mailbox
keeps the original. The Worker logs `forward_skipped_auto_forwarded` and sets
`cookie.forward.outcome` to `skipped_auto_forwarded`. This covers both mail that
first arrived in Gmail and the copy Gmail returns after the Worker forwarded a
directly addressed message. Before this, Gmail rate limited those returned
copies (`421 4.7.28 ... unusual rate of unsolicited mail`), the handler threw,
and Gmail redelivered an already stored message for up to four hours. A
directly addressed message can still meet that rate limit; it is stored on the
first attempt and its sender retries until Gmail accepts the copy.

Cloudflare Email Routing rejects a message that fails DMARC before this Worker
runs, so nothing here logs or stores it. Mail Gmail auto-forwards can fail that
way when the original only passed DMARC through SPF; Gmail keeps the original
and receives a bounce. The Email Routing activity log lists these as
`DMARC checks failed`.

### Articles published by email

`blog@allisterantosik.com` has its own Email Routing rule, which sends that address to `blog-email-publish` instead of the catch-all (README, "Blog email publishing"). When an emailed article does not appear on the blog:

1. Look in Sentry for `service:blog-email-publish`. An email the Worker accepted without publishing is reported there with the reason: no subject, no content, a title already taken, GitHub refusing the commit, or automatic mail (`publish_skipped` with `reason` `auto_submitted` or `calendar`: an out-of-office answer or calendar reply Cookie sent from the owner's address). `GitHub lookup responded 401` means `BLOG_GITHUB_TOKEN` is missing, wrong or expired.
2. With no Sentry event, read the Email Routing activity log. `DMARC checks failed` means the mail was not signed for the domain, and the Worker never ran. A rejected delivery with `This address only accepts mail from its owner` means the From address was not `ALLOWED_SENDER`.
3. A commit on the blog repository's default branch with no new page is a failed Vercel build; the previous version of the site stays live.

## Inbound health

Two Sentry cron monitors watch the scheduled work: `mail-app-ingest-sweeps` (every 15 minutes) and `mail-app-ingest-workspace-search-drift` (at 7, 22, 37 and 52 past the hour). Sentry creates each monitor on its first check-in. A cron that stops running shows as a missed check-in.

After the sweeps, the 15-minute run also checks inbound health. Each failing condition is reported as an error-level Sentry message with a fixed fingerprint, so repeats on later ticks stay one issue:

- `Inbound mail has gone quiet` (`inbound-stale`): the newest stored inbound message is older than `INBOUND_STALE_HOURS` (default 12). That default sits above the 120-day p99 gap of 6.4 hours. Gaps of 16.7, 17.9 and 20.4 hours have each occurred, so a natural quiet spell that long will alert. Check the catch-all rule first.
- `Message enrichment has stayed pending` (`pending-enrichment`): a message's classification has been pending for longer than `PENDING_ENRICHMENT_MAX_MINUTES` (default 60). Check `OPENAI_API_KEY`, the shared AI budget, and recent `ai_recovery` reports.
- `Catch-all email routing no longer delivers to mail-app-ingest` (`email-routing-drift`): the catch-all rule is disabled or has no worker action naming this Worker. The check needs both `CLOUDFLARE_EMAIL_ROUTING_TOKEN` (a secret) and `EMAIL_ROUTING_ZONE_ID` (a variable). Without them it is skipped, and one log line says so. The token needs zone-scoped read access to Email Routing rules; confirm the exact permission name in Cloudflare's token form.

The routing API read retries a request timeout or a `5xx` once after one second, with a fresh 10-second deadline. Other API rejections fail immediately and are reported as a failed check. A second timeout is only logged, as `email_routing_check_timed_out`: the next tick reads the rule again, and mail that has really stopped arriving is caught by the stale-inbound check.

A check that cannot run is reported as an `inbound_health` exception. The checks never throw, and a failing check does not stop the sweeps. The owner's address is never sent to Sentry.

## Database health

After the inbound checks, the 15-minute run reads Postgres's own statistics, which cover every client of the database and not only the Workers. Each failing condition is an error-level Sentry message under the `db_health` operation with a fixed fingerprint, so repeats on later ticks stay one issue. Every tick also logs one `db_health_checked` line with what it saw.

- `Database statements are running slower than their baseline` (`query-regression`): a statement's mean execution time since the previous tick is at least three times its mean before it, and at least `DB_REGRESSION_MIN_MS` (default 200). It needs twenty calls in the interval and twenty before it, and leaves out advisory locks, whose time is spent waiting. The issue carries query ids, call counts and timings, never the statement. Read the statement in Supabase's SQL editor:

  ```sql
  SELECT query, calls, mean_exec_time, max_exec_time, rows
  FROM extensions.pg_stat_statements
  WHERE queryid = <worst_queryid>;
  ```

  Then run it under `EXPLAIN (ANALYZE, BUFFERS)` with representative values, and look in the Postgres logs: a statement that takes a second or longer is logged with its plan. Supabase's Query Performance report shows the same statistics with index advice.

- `Database queries have been running for a long time` (`long-running-query`): one of this role's queries has been active for longer than `DB_LONG_QUERY_SECONDS` (default 30) without waiting on a lock. Find it with `SELECT pid, now() - query_start AS running, state, wait_event_type, left(query, 120) FROM pg_stat_activity WHERE state = 'active' ORDER BY query_start;` and end it with `SELECT pg_cancel_backend(<pid>);` if it should not be running. The server's `statement_timeout` is two minutes.
- `Database sessions are waiting on locks` (`lock-wait`): a session has waited on a lock for more than ten seconds. `SELECT pid, pg_blocking_pids(pid) AS blocked_by, left(query, 120) FROM pg_stat_activity WHERE wait_event_type = 'Lock';` names the blocker; a migration holding a table lock and a transaction left open are the usual causes. Postgres also logs each lock wait.
- `Database connections are close to the limit` (`connection-saturation`): client sessions use at least 80% of `max_connections` (60 on the current instance; 19 were in use on 2026-11-11). Hyperdrive pools the Workers' connections, so look for a client that bypasses it: `SELECT usename, application_name, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' GROUP BY 1, 2 ORDER BY 3 DESC;`.

The comparison needs the `db_query_stats` table from migration `0112_db_query_stats.sql`, which holds the previous tick's counters. Until it is applied the comparison is skipped with one `db_query_stats_unavailable` log line per isolate and nothing is reported; the session checks run regardless. After a statistics reset, or when Postgres evicts a statement from `pg_stat_statements`, that statement is not compared on the next tick and gets a fresh baseline. The check sees a condition that lasts across a tick; for a single slow query between ticks use the query timings in Analytics Engine (README, "Query timings").

A check that cannot run is reported as a `db_health` exception with the check's name. The checks never throw, and a failing check does not change the cron's outcome.

## Local development

Copy the Worker's secret template beside its Wrangler configuration, set the documented environment values, and run:

```bash
cp workers/mail-app-ingest/.dev.vars.example workers/mail-app-ingest/.dev.vars
npm install
npm run dev -- mail-app-ingest
```

Use a development Supabase project. Do not connect local Worker sessions to production unless the task explicitly requires it.

## Rotate credentials

Update the GitHub repository secret first, then run the `Deploy` workflow for the Workers whose `workers/manifest.json` entry lists it; each deploy synchronizes that Worker's secrets. Confirm the deployed Worker reports no authentication errors.

`cookie-web-calendar`'s Google secrets are not in GitHub: rotate `GOOGLE_CLIENT_SECRET` with `wrangler secret put` after creating the new secret in the Google Cloud console. Rotating `GOOGLE_TOKEN_ENCRYPTION_KEY` makes every stored Google connection undecryptable — users see Google Calendar as needing a reconnect in Settings and sign in again; truncate `google_calendar_connections` first if the old ciphertext should not linger.

`cookie-web-tasks`'s `TODOIST_TOKEN_ENCRYPTION_KEY` is likewise not in GitHub. Rotating it makes every stored Todoist token undecryptable — the next sync records "The saved token could not be read" on each connection and Settings asks for the token again; truncate `todoist_connections` first if the old ciphertext should not linger. Mirrored tasks and projects keep their `todoist_id` and are picked up in place once a token is saved again.

`cookie-web-automations`'s `MCP_TOKEN_ENCRYPTION_KEY` is likewise not in GitHub. Rotating it makes every stored MCP connection undecryptable — Automations, Connections shows "The saved sign-in could not be read. Connect again." and the person signs in again; truncate `mcp_connections` first if the old ciphertext should not linger.

`blog-email-publish`'s `BLOG_GITHUB_TOKEN` is not in GitHub either. Create a new fine-grained token for the blog repository (Contents: Read and write), store it with `wrangler secret put`, and delete the old one. Emails sent in between are accepted and not published; send them again.

When rotating the database password, update the Cloudflare Hyperdrive origin and the local connection string separately.

## Incident response

For AI-only failures, leave email routing active while investigating. If retries are causing load or repeated errors, disable the scheduled trigger and pause the retry queue (`npx wrangler queues pause-delivery mail-ai-retry`, then `resume-delivery`), or roll back the Worker.

For storage or delivery failures, inspect Worker logs and Sentry first. If needed, route mail directly to the fallback mailbox while the Worker is repaired.

## Restore files from the backup

`cookie-files-backup` holds a copy of every file in `cookie-files` under the same key (README, "File backup"). The hourly `file_backup` log's `only_in_backup` counts copies whose file is gone: a few are files deleted in the last month, a jump means files were lost.

Find the key in `attachments.blob_url`, `outbound_attachments.blob_url`, `document_images.pathname`, `document_files.object_key` or `task_comments.object_key`. For an old Vercel Blob address, the key is its path without the leading slash. Then copy the file back with its original content type:

```sh
npx wrangler r2 object get "cookie-files-backup/<key>" --remote --file restored
npx wrangler r2 object put "cookie-files/<key>" --remote --file restored --content-type "<type>"
```

For many files, use R2's Super Slurper (Cloudflare dashboard, R2, Data migration) from `cookie-files-backup` to `cookie-files` with **Overwrite files?** set to **Skip**. It also brings back files deleted on purpose in the last month; nothing refers to those, and they can be left.

## Rollback

Any Worker can be rolled back to an earlier version. Every version `Deploy` creates is tagged with the first 12 characters of its commit SHA and carries the full SHA in its message, so the target is the version whose tag is the last good commit. Run these from the repository root with Cloudflare credentials (`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, or `wrangler login`):

```bash
# List the 10 most recent versions with their tags and messages.
npx wrangler versions list --config workers/<worker>/wrangler.jsonc
# Roll back to the version tagged with the last good commit.
npx wrangler rollback <version-id> --config workers/<worker>/wrangler.jsonc \
  --message "Roll back to <sha>: <reason>"
```

Secret syncs also create versions (they carry the secrets, not new code), and after a `Deploy` with **after_rollback** two versions carry the same tag: roll back to the newest version with the tag you want. Older versions than the last 10 are in the Cloudflare dashboard (Workers → the Worker → Deployments). `wrangler rollback` with no version ID goes back one deployment. When rolling back several Workers, roll back tier 2 (`cookie-web-automations`, `cookie-mcp`) before the tier-1 Workers whose `Internal` entrypoints they call, so nothing calls a method that is no longer there.

The next deploy of a Worker that was rolled back must go one Worker at a time with **after_rollback** ticked in the `Deploy` workflow. Without it that Worker fails at "secret sync failed", because Cloudflare will not change secrets while the newest version is not the live one.

Avoid rolling back database migrations during an incident. The AI schema changes are additive and safe to leave in place while the Worker is reverted.

## postgres.js must stay on v3

The Workers use postgres.js 3 (`"postgres": "^3.4.12"`). Do not move to v4.

**What happened.** On 2026-12-17 the dependency update to postgres.js 4 (`^4.3.0`, with `infer: true` in `createSql`) was deployed. Database requests then hung inside Cloudflare Workers, and every Worker was rolled back in Cloudflare (see [Rollback](#rollback)). #145 returned `main` to v3 and removed `infer`.

**Symptom.** Requests that touched the database never completed: no error and no response until the invocation was cancelled or timed out. `/health` and CI stayed green, because neither makes a real database request through Hyperdrive.

**Guard.** `shared/postgres-pin.test.js` fails when `package.json`, the installed package or the lockfile is not on major 3, and when `createSql` stops passing `prepare: false`, `max: 1`, `idle_timeout` and `connect_timeout` or starts passing `ssl`. Update it only together with a verified upgrade. There is no dependency bot in this repository to ignore, so a manual "update to latest" is the risk.

**Testing a future major safely.**

1. Make the change on a branch and run `npm run test:db`; it passes on v4 as well, so it proves nothing about Workers.
2. Deploy one low-traffic Worker (single Worker, `Deploy` workflow) and exercise real database requests through its route, with an authenticated caller.
3. Check outcomes, not `/health`: responses complete with the expected data, no growth in cancelled or timed-out invocations in Workers observability, and no new Sentry errors.
4. Only then deploy the rest, one tier at a time, checking again. Roll back at the first hang.

## Task subtree repair

Coordinate `migrations/0065_task_subtree_projects.sql` with the updated tasks Worker. The migration repairs existing descendants into their root's project and adds an index on `parent_id`. The Worker serializes structural changes per owner and moves descendants in the same transaction as the parent. Older handlers can recreate the mismatch, so deploy the Worker promptly with the repair. No production migration is implied by a local test or deployment dry run.
