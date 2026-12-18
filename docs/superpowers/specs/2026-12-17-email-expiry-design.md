# Email Expiry design

Status: approved 2026-12-17. Covers Cookie-Worker, Cookie-Web and Cookie-Docs.

## Intent

Delete mail that is only useful briefly (verification codes, promotions and
similar) on a schedule the owner sets, and say so on the email beforehand. The
assumed reason is to keep the inbox and search free of dead mail without manual
tidying.

**Decided by the owner:** existing mail does not need to be covered.
They approved the rest of this document as written.

## Goals

- Per-type switches and day counts in Settings.
- A "Will be deleted in x days" notice on the email, with a way to keep it.
- The notice and the deletion always agree.

## Non-goals

- Reclassifying old mail, a Trash folder, notices in the inbox list, iOS work.
- Reading an offer's own end date. Days count from arrival.

## Must not happen

- Deleting an email whose owner showed they want it, or one the AI was unsure of.
- Deleting an email that never had a chance to show its notice.

## Approaches

1. **AI type on each new email, delete date derived from settings (chosen by
   Claude, as the how was left open).** Uses the existing classification call.
   A settings change applies at once because no date is stored.
2. **Reuse the owner's categories or labels.** Less AI work, but renaming or
   removing one would silently change what is deleted.
3. **Keyword and sender matching.** No AI, but too easily fooled when a deletion
   cannot be undone in the app.

## Behaviour

### Settings → Email Expiry

| Type               | Default | Days | Examples                       |
| ------------------ | ------- | ---- | ------------------------------ |
| Verification codes | Off     | 1    | One-time codes                 |
| Promotions         | Off     | 14   | Sales, offers, marketing       |
| Other short-lived  | Off     | 7    | Sign-in links, event reminders |

Days are whole numbers from 1 to 365. Security alerts, newsletters and mail
written by a person are not short-lived.

### When an email expires

- Only mail that arrives after its type was switched on. Switching a type off
  and on again starts afresh.
- The date is the latest of: arrival plus the type's days; one day after the
  days were last changed; one day after the email was classified. Arrival is
  `released_at` for mail released from New senders, otherwise `created_at`.
- Mail marked Done still expires.

### What is never deleted

- Starred, kept, sent, or in Paper Trail.
- Ever snoozed (`scheduled_for` is set), so it cannot vanish as it returns.
- In a conversation containing a message the owner sent. This also covers
  follow-up reminders, which exist only on sent mail.
- Being replied to: a saved draft or scheduled send answers it. (Added while
  planning.)
- With a private note on the email or its conversation.
- Held, blocked or spam. Those keep their existing rules.
- Classified with confidence below 0.9.
- With an open commitment or a calendar invitation attached. (Added after
  review.)

### A day's notice (added after review)

The rules above say when an email is due. It is deleted no sooner than a day
after a sweep first found it due to expire, and the count starts again if it
stops being due in between. So an old email whose star, note, draft reply or
snooze is removed shows its notice for a day before it goes, and no email is
deleted on the first sweep that sees it. The sweep records this in
`messages.expiry_armed_at`; no other Worker has to.

Keep on an email that was deleted while its notice was still on screen brings
it back.

### Notice

Shown on the open email, including one expanded within a conversation:

    Will be deleted in 3 days · Promotion      [Keep]

Days round up. With 24 hours or less left it reads "Will be deleted today".
Keep exempts the email permanently and removes the notice. If saving fails, the
notice stays and an error is shown.

## How it fits

- **Migration:** nullable expiry type on `message_ai`; a kept flag on `messages`.
- **`mail-app-ingest`:** the classifier returns a type and a confidence. A new
  sweep on the 15-minute cron soft-deletes expired mail, at most 500 per tick,
  clears `search_indexed_at`, and locks each email and its conversation while it
  rechecks, so a reply, note or draft cannot land in between.
  Failures are logged and reported without stopping other sweeps.
- **Shared rule:** one SQL definition of the delete date, used by both the sweep
  and `cookie-web-messages`, which returns the type and date with an email.
- **`cookie-web-messages`:** accepts Keep, and `GET /messages/expiry?id=` gives
  the type and date alone, which the notice asks for each time it is shown.
- **`cookie-web-emails`:** `GET`/`PUT /emails/expiry`, stored in `users.prefs`. A
  save changes only the types it names.
- **Cookie-Web:** the settings section and the notice.
- **Cookie-Docs:** document it and remove the idea from `ideas.md`.

Order: migration, Workers, then web. Each must tolerate the next being absent.

## Testing

- Database tests for every date rule and exemption, including Keep, a star or a
  reply landing while the sweep waits for the row.
- Classifier tests for missing, unknown and low-confidence types.
- Web tests for the settings, notice wording, Keep and a failed Keep.

## Left to the builder

Names, exact copy of hints and errors, styling within the existing reader.
