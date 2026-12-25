# Faster retries for AI email sorting: design

Status: approved by the owner on 2026-12-25. The owner picked approach A on
2026-12-25. Changes `mail-app-ingest`, and one condition in
`cookie-web-notifications`.

## Intent

New mail is sorted by AI as it arrives, usually within about 6 seconds. When
that first run fails or is cut short, the message waits for a 15-minute cron.
In the 30 days to 2026-12-25, 39 of 1,883 messages (2%) took over 5 minutes.
A Cloudflare Queue should retry those within a few minutes instead.

## Goals

- A message whose first run did not finish is tried again about 1 minute after
  it arrives, and once more about 4 minutes after that.
- Mail that sorts first time is no slower than today.

## Non-goals

- Queues for file indexing, notifications or scheduled sending.
- Any change to storing, forwarding or search-indexing mail.
- Retrying sooner once the daily AI budget is spent.

## Anti-goals

- Losing or delaying mail because the queue is unavailable.
- Email content leaving the database for the queue.
- Creating a rule's task twice.

## Approaches

- **A. Queue as a second try (chosen).** The first run stays inline. Every
  stored message also queues a delayed check, which does nothing if sorting has
  finished. It costs one mostly idle queue message per email.
- **B. Queue all sorting.** One path, but all mail waits for queue delivery,
  usually seconds and occasionally over a minute.
  The owner wants this kept as a possible later step, so it is out of scope
  here. The same queue and consumer could serve it.
- Queueing only after a failure was ruled out: a run that is cut short never
  reaches the code that would queue it.

## Behaviour

1. Once a message is stored, including by the late-store path, and before its
   inline run starts, the Worker sends `{ messageUuid }` to the queue
   `mail-ai-retry` with a 60-second delay. A failed send is logged and reported,
   and changes nothing else. Nothing is sent without an OpenAI key.
2. The same Worker consumes the queue. It claims the row only if it is still
   `pending` or `failed`, is under the attempt limit, and was not touched in the
   last 30 seconds. It then reads the message from Postgres and runs the
   existing enrichment.
3. What happens to the queue message:

   | Result                                                  | Queue message          |
   | ------------------------------------------------------- | ---------------------- |
   | Already sorted, deleted, or out of attempts             | Done                   |
   | Sorted now                                              | Done                   |
   | Daily AI budget spent                                   | Done; left to the cron |
   | Sorting failed, database error, or another run holds it | Try again in 4 minutes |

4. The queue delivers at most twice (`max_retries: 1`). There is no dead-letter
   queue: `message_ai` stays the record of unfinished work, and the unchanged
   15-minute cron picks up whatever is left.

`MAX_ENRICHMENT_ATTEMPTS` goes from 3 to 5. Outages (`401`, `429`, `5xx`)
already do not count, but timeouts and region refusals do. At 3, the inline run
and two queue tries would use every attempt within about 5 minutes and leave
the cron none. Two consequences:

- A message that always fails can use two more slots of the 200-a-day AI budget.
- A task a rule is holding for that message is created up to about 30 minutes
  later than today, because it waits until sorting gives up.

Duplicate deliveries and overlapping runs are safe: enrichment locks the row
and stands down if another run has completed it. Review found that a failing run
could still mark a message another run had sorted as failed, which hid it and
could repeat its tasks; the failure write now leaves completed rows alone. With
that, the worst case is one wasted AI call.

Notifications for unsorted mail are held for 5 minutes. That was measured from
`updated_at`, which each retry re-stamps, so on a day the AI budget ran out the
browser would have given up first. It is now measured from arrival
(`message_ai.created_at`). Deploy `cookie-web-notifications` first.

## Configuration and rollout

- Producer and consumer bindings in `workers/mail-app-ingest/wrangler.jsonc`,
  with batches of up to 10 and one consumer at a time, matching the cron's load.
- Create `mail-ai-retry` before deploying. The deploy token may need the Queues
  permission; that has not been checked.
- No database migration and no new secret or package.
- About 6,000 queue operations a month, against 1 million included on Workers
  Paid (10,000 a day on Free).
- To undo it, deploy the previous version. The cron still covers every message.

## Checks

- Tests: a check is queued for on-time and late stores but not duplicates; a
  failed send does not affect the mail; each row of the table above; the new
  attempt limit; and, against a real database, that the claim skips sorted and
  recently touched rows.
- After release: the queue drains, and the share of messages taking over 5
  minutes falls. Region refusals should clear on the queue, as they do on the
  cron, because no sending server is involved. Confirm that on live mail.
- Update the README and runbook, including their outdated "three" for the
  cron's batch size (it is 10).
