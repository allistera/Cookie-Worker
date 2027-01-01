# News Picks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a "Picked for you" section to The World Today, built daily by a News Picks automation.

**Architecture:** `data-enricher` gains a `news_picks` phase that collects, scores and summarises stories and stores them as their own `summaries` row. The automation reaches it through `cookie-web-tasks`, as AI Today Refresh does. `GET /tasks` appends the picks to the news it already returns.

**Tech Stack:** Cloudflare Workers, postgres.js, OpenAI Responses API, Vitest; Vue 3 in Cookie-Web. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-01-news-picks-design.md`

## Global Constraints

- At most 10 picks, minimum score 6, window 24 hours, hidden after 26 hours.
- Hacker News minimum: 100 points.
- Summary kind `news_picks`; automation handler `news_picks`; tool `cookie_refresh_news_picks`.
- Section title `Picked for you`, emoji `✨`. Automation name `News Picks`, AI Task `Refresh my news picks.`, schedule `0 6 * * *` Europe/London, added switched off.
- The existing news sections and the `today` and `digest` phases do not change.
- No migration: `summaries.kind` has no check constraint.
- Nothing is merged, deployed or switched on without the owner's approval.

## Review Focus

- A story that is also in the GitHub section: shown once (Task 4).
- An article containing instructions to the model: treated as text, and no new link can appear (Tasks 1 and 2).
- A Hacker News post with no outside link: links to its discussion page (Task 1).
- A run repeated on the same day: replaces that day's picks (Task 3).
- A paywalled, very large or non-HTML article: the story stays, with its feed description or no summary (Task 2).

---

### Task 1: Collect and choose stories

**Files:**

- Create: `workers/data-enricher/src/pick-sources.js`, `workers/data-enricher/src/picks.js`
- Test: `workers/data-enricher/test/pick-sources.test.js`, `workers/data-enricher/test/picks.test.js`

**Interfaces:**

- Consumes: `parseFeed(xml, feedUrl)` from `shared/rssFeed.js`; `fetchWithTimeout`, `readTextCapped` from `shared/fetch.js`; `requestResponses`, `parseOutputJson` from `shared/openai.js`.
- Produces: `Story = {title: string, url: string, description: string, meta: string}`; `fetchStories(now: Date): Promise<{stories: Story[], failed: string[]}>`; `applyScores(output: unknown, stories: Story[]): Story[]`; `chooseStories(stories, interests, {apiKey, model}): Promise<Story[]>`; `class PicksError extends Error` with `reason: 'sources' | 'scoring'`.

- [ ] **Step 1: Write failing source tests** with a stubbed `fetch`:
  - `keeps only stories from the last 24 hours`
  - `links a Hacker News post with no url to its discussion` expects `https://news.ycombinator.com/item?id=<objectID>`
  - `asks Hacker News for stories with 100 points or more` checks the request's `numericFilters`
  - `names the source in meta` expects `Hacker News · ▲ 250` and `Simon Willison`
  - `keeps the other sources when one fails` expects `failed` to equal `['GitHub Blog']`
  - `throws PicksError "sources" when every source fails`
  - `lists an address found in two sources once`
- [ ] **Step 2: Run them.** `npx vitest run workers/data-enricher/test/pick-sources.test.js` fails: module not found.
- [ ] **Step 3: Implement `pick-sources.js`.** Hacker News through `https://hn.algolia.com/api/v1/search` (`tags=story`, `hitsPerPage=40`). Feeds: `simonwillison.net/atom/everything/`, `www.seangoedecke.com/rss.xml`, `github.blog/feed/`, `blog.cloudflare.com/rss/`, `huggingface.co/blog/feed.xml`, `www.technologyreview.com/feed/`, `feeds.arstechnica.com/arstechnica/technology-lab`.
- [ ] **Step 4: Write failing choosing tests.** The model returns `{scores: [{index, score, duplicateOf: number | null}]}`:
  - `keeps scores of 6 or more, best first, at most 10`
  - `drops a repeat and keeps the story it repeats`
  - `ignores an index that was not offered, and a repeated index`
  - `scores for a general technology reader when there are no interests`
  - `tells the model that candidates are untrusted data`
  - `throws PicksError "scoring" when the model call fails`
- [ ] **Step 5: Implement `picks.js`**, adapting Horizon's scoring rubric and duplicate rules. Put its MIT copyright and permission notice at the top of the file.
- [ ] **Step 6: Run both files; all pass. Commit** `Collect and score stories for news picks`.

### Task 2: Summarise the chosen stories

**Files:**

- Create: `workers/data-enricher/src/articleText.js`
- Modify: `workers/data-enricher/src/picks.js`, `workers/data-enricher/wrangler.jsonc`
- Test: `workers/data-enricher/test/articleText.test.js`, `workers/data-enricher/test/picks.test.js`

**Interfaces:**

- Consumes: `requestPublicHttps(url, options)` from `shared/safe-https.js`; `Story`, `chooseStories` and `fetchStories` from Task 1.
- Produces: `readArticle(url: string): Promise<string>`, which never throws and returns `''` when unreadable; `buildPicks({interests, apiKey, model, now}): Promise<{items: Story[], failed: string[]}>`, where `description` is the summary.

- [ ] **Step 1: Write failing article tests:** `returns the page's text without scripts, styles or navigation`, `returns at most 6000 characters`, `returns "" for a PDF`, `returns "" for a 403`, `returns "" when the address is not public`.
- [ ] **Step 2: Implement `readArticle`** with a 10 second limit and a 1 MB cap. Add `global_fetch_strictly_public` to the Worker's compatibility flags, as `cookie-web-automations` has.
- [ ] **Step 3: Write failing summary tests.** The model returns `{summaries: [{index, summary}]}`:
  - `uses the model's summary as the description`
  - `asks for no summary when a story has neither article text nor a description` expects `description` to be `''`
  - `keeps feed descriptions when the summary call fails`
  - `never changes a title or a link`
  - `makes no summary call when nothing was chosen`
- [ ] **Step 4: Implement `buildPicks`.** Cut feed descriptions used as a fallback to 300 characters.
- [ ] **Step 5: Run both files; all pass. Commit** `Summarise news picks from their articles`.

### Task 3: Store the picks and run the phase

**Files:**

- Modify: `workers/data-enricher/src/store.js`, `workers/data-enricher/src/worker.js`, `workers/cookie-web-tasks/src/refresh.js`, `workers/cookie-web-tasks/src/worker.js`
- Test: `workers/data-enricher/test/store.test.js`, `run-phases.test.js`, `fetch.test.js`; `workers/cookie-web-tasks/test/refresh.test.js`, `worker.test.js`

**Interfaces:**

- Consumes: `buildPicks` and `PicksError`.
- Produces: `storePicks(sql, userId, items, model)` with `raw = {items, prompt_version: 'news-picks-v1'}`; `POST /run?phase=news_picks` returning `{status: 'ok', phase: 'news_picks', stories: number, failedSources: string[]}`, or 500 `{status: 'failed', reason: 'sources' | 'scoring' | 'unknown'}`; `POST /tasks/news-picks/refresh` returning `{stories, failedSources}`, or 502 `{error, reason}`.

- [ ] **Step 1: Write failing tests:** `replaces the last picks`; `runs news picks alone` (no triage, news or commitments); `says which step failed without the error's own text`; `a today run never builds picks`; `is limited to the mailbox owner` (403); `passes the reason on` (502); `shares the refresh rate limit` (429).
- [ ] **Step 2: Implement.** Reuse `replaceSingletonSummary`, the owner check and the `enricher` rate limit.
- [ ] **Step 3: Run the five files; all pass. Commit** `Run news picks through the enricher`.

### Task 4: Return the picks with the news

**Files:**

- Modify: `workers/cookie-web-tasks/src/tasks/tasks.js`
- Test: `workers/cookie-web-tasks/test/tasks/tasks.test.js`

**Interfaces:**

- Consumes: `summaries` rows of kind `news_picks`.
- Produces: `buildNews(row, picksRow = null, now = Date.now())`, with the response shape unchanged.

- [ ] **Step 1: Write failing tests:** `adds Picked for you after the other sections`; `leaves out a story another section already has`; `hides picks older than 26 hours`; `shows picks when there is no other news`; `adds no section for an empty list`; `drops a pick without a web link`.
- [ ] **Step 2: Implement**, adding `news_picks` to the kinds `fetchLatestSummaries` reads.
- [ ] **Step 3: Run the file; all pass. Commit** `Show news picks in The World Today`.

### Task 5: Add the News Picks automation

**Files:**

- Modify: `workers/cookie-web-automations/src/systemAutomations.js`, `workers/cookie-web-automations/src/jobTools.js`, `README.md`, `RUNBOOK.md`
- Test: `workers/cookie-web-automations/test/systemAutomations.test.js`, `jobTools.test.js`, `tools.test.js`

**Interfaces:**

- Consumes: `POST /tasks/news-picks/refresh`.
- Produces: handler `news_picks`; tool `cookie_refresh_news_picks`.

- [ ] **Step 1: Write failing tests:** `adds News Picks for the owner, switched off` (`enabled` false, `next_run_at` null); `leaves a News Picks the owner changed as it is`; `reports how many stories it picked` expects `Picked 8 stories.`; `names sources that failed` expects `Picked 8 stories. Could not read GitHub Blog.`; `says when nothing was good enough` expects `No stories were worth picking today.`; `explains a failure` expects `None of the news sources could be read.` and `The stories could not be scored.`
- [ ] **Step 2: Implement.** Check that Run now works while the automation is switched off; if it does not, stop and report.
- [ ] **Step 3: Update the README** (Worker table, job tools, system automations) **and RUNBOOK** (the phase and its log events).
- [ ] **Step 4: Run** the three files, then `npm run lint`, `format:check`, `knip`, `typecheck`, `npm run types -- --all --check`, `npm run dry-run -- --all` and `npm audit`. **Commit** `Add the News Picks automation`.

### Task 6: Cookie-Web

**Files (Cookie-Web):**

- Modify: `src/components/AutomationDryRunPreview.vue`, `src/views/AIInboxView.vue` (empty message), `scripts/localApi/plugin.js`, `README.md`
- Test: the dry-run preview and `AIInboxView` specs

- [ ] **Step 1: Write failing tests:** the dry-run preview labels the tool `Refresh news picks`; the empty message mentions News Picks in Automations.
- [ ] **Step 2: Implement**, and give the fake API a Picked for you section and the News Picks automation.
- [ ] **Step 3: Run** related tests, `npm run lint`, `knip`, `format:check`, `npm audit`, `build`, and the browser tests that open the briefing and Automations. **Commit** `Support news picks`.

### Task 7: Review and release

- [ ] **Step 1:** Review both branches as a whole and fix what it finds.
- [ ] **Step 2:** Push, open both pull requests and wait for CI.
- [ ] **Step 3:** Ask the owner before merging. Deploy the Worker first, then Cookie-Web.
- [ ] **Step 4:** With approval, run News Picks once. Report its stories, time taken and OpenAI usage.
- [ ] **Step 5:** Ask the owner whether to switch on the schedule.
