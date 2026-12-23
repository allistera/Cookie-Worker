# Cookie Timeline

Approved 2026-12-23.

## Why

Remembering and reporting your own work: rebuilding a day for a standup, a
timesheet or a client update, and answering "What did I work on last
Tuesday?" without opening four apps.

## What the user sees

- **Timeline** in the sidebar's Areas (after Commitments), at `/timeline`, and
  in the command palette.
- Grouped by day ("Today", "Yesterday", "Tue 22 Dec"), newest first; scrolling
  loads earlier weeks.
- Each row: time, an icon, one line ("Received *Proposal* from James Ward",
  "Sent *Revised proposal* to James Ward", "Created task *Review proposal*",
  "Completed *Review proposal*", "Edited *Project Requirements*", "Meeting
  *Project meeting*"). Clicking opens the email, task, document or event.
- Activity included:
  - Mail received and sent (not deleted, spam, unscreened, or still scheduled).
  - Tasks created, completed, reopened and deleted. Task edits are left out
    as noise.
  - Documents created, and edited, with saves to one document within the same
    hour shown as one row ("edited with AI" when the AI made the change).
  - Calendar events that have ended, from every calendar the Calendar view
    shows (Google included), not all-day events.
- Filters: activity type toggles, a date to jump to, a project (matches tasks
  only), a person's email address (matches mail only). A filter that can't
  match a type hides that type while it is set, and says so.
- The assistant chat answers "what did I work on / do <day>" questions from
  the same rows (Cookie mail, tasks and documents for that day; it already
  sees Cookie calendar events).

## Non-goals

A new activity-tracking log, attendance tracking, other people's activity,
exports, editing from the timeline.

## Constraints and known limits

- Assembled from what Cookie already stores: messages, task_activity,
  documents and document_versions, calendar events. History appears on day
  one.
- Document versions older than 30 days are thinned to one a day, so older
  days show at most one edit per document per day.
- "Meeting" means an event that was on your calendar and has ended; Cookie
  doesn't know whether you went.
- Only tasks have projects; no attendees are stored, so person matches mail.

## Approaches

1. **Assemble on read (picked).** One Worker route unions the existing
   tables for a date window; the Web adds calendar events from the calendar
   API it already uses (which merges Google). No new writes, full history
   immediately; cost is a multi-table query per window and limits set by
   what each table keeps.
2. A new activity log written by every Worker. Uniform and cheap to read, but
   starts empty, needs writes in every service, and duplicates task_activity.
3. Client-side only, calling each app's API. No server change, but no
   person/date filtering at the source, many requests, and the assistant
   couldn't use it.

## Builder's calls

- `GET /timeline` lives in cookie-web-search (it already reads mail, events
  and files across apps, and hosts the chat). Window: `from`/`to` dates
  (≤ 31 days) in the caller's time zone; at most 500 items, newest first,
  with `truncated`.
- The Web loads a week at a time and merges ended calendar events from
  `GET /calendar-events` for the same window.
- One migration: an index on `document_versions (user_id, edited_at DESC)`.
