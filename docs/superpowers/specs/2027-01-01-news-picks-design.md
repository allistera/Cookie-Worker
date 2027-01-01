# News Picks design

Approved in conversation on 1 January 2027.

## Intent

The World Today, the news card in the Daily briefing, shows lists in source
order or ranked by interest. Add one section, **Picked for you**: a few stories
worth reading, chosen against the owner's interests, each with a short summary.
The method is adapted from [Horizon](https://github.com/Thysrael/Horizon)
(MIT): collect, score, merge repeats, summarise.

## Goals

- Up to 20 stories at the end of The World Today, each with a link, its source
  and a short summary.
- A **News Picks** system automation: its time can be changed, it can be
  switched off or run now, and its runs are recorded.
- One failing source does not cost the others. A failed run says why in the
  automation's activity.

## Non-goals

- The existing headlines, GitHub and Product Hunt sections do not change.
- No settings screen for sources, no background web research, no summaries of
  reader comments, no Reddit or social sources.
- The separate daily-news email does not change.

## Anti-goals

- A summary that is a guess. A story whose article cannot be read keeps its
  feed description, or shows no summary.
- A link that no source supplied.
- A failed or late run that breaks the rest of the briefing.

## Approaches

1. **Run Horizon in a Cloudflare Container, started by an automation.** All of
   Horizon's sources and updates, but the repository's first container.
2. **Horizon's method in Cookie's own code, run by an automation (chosen).** No
   container or Python, and it reuses the feed parser, the OpenAI client and
   the automation Workflow. New sources have to be built.
3. **Horizon in GitHub Actions.** Needs a private repository and another access
   key.

## Behaviour

- **Sources, last 24 hours:** Hacker News stories with 100 points or more, and
  the feeds of Simon Willison, Sean Goedecke, GitHub Blog, Cloudflare Blog,
  Hugging Face, MIT Technology Review and Ars Technica.
- **Choosing:** one model call scores every candidate from 0 to 10 and names
  repeats of the same event. Stories scoring 3 or more are kept, best first, up
  to 20: scores vary between runs, so a higher mark left too few. With no interests saved, it scores for a general technology reader.
- **Summaries:** the chosen articles are fetched, then one model call writes at
  most two sentences for each from that text. If this call fails, the stories
  are stored with their feed descriptions.
- **Schedule:** every hour (first planned as daily at 06:00; changed by the owner
  before release). It is added **switched off**, so one run can be measured
  before the schedule is turned on.
- **Display:** the section is added to the news `GET /tasks` already returns. A
  story already in another section is left out. Stories the other sections show are also skipped before
  choosing, so they take none of the places. Each run replaces the last picks. Picks older than 26 hours are hidden.
- **Nothing good enough:** the run succeeds, says so, and stores an empty list.

## Constraints

- The Workflow's tool step stops after 3 minutes. Feeds (15 s), scoring (60 s),
  articles (10 s) and summaries (60 s) total 145 s at most.
- Articles are fetched through `shared/safe-https.js`, because their addresses
  come from strangers.
- Titles, descriptions and articles are untrusted text, never instructions.
- OpenAI receives the interests and public stories only.

## Left to the builder

Internal helper names, log fields and the exact wording of prompts, within the
rules above.
