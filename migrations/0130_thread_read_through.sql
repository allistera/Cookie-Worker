-- How far the owner has read each conversation, so the reader can show only
-- what arrived since. It is the arrival time (messages.created_at) of the newest
-- message they have seen, not the time they looked: a message that lands while
-- the conversation is open must still count as new. messages.is_unread cannot
-- answer this, since rules and bulk actions clear it on mail nobody opened.
-- NULL means the conversation has not been opened since this column was added.
BEGIN;

ALTER TABLE public.threads ADD COLUMN read_through_at timestamptz;

COMMIT;
