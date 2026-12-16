-- 0129_private_notes.sql
-- The mailbox owner's own notes on a message or a whole conversation.
-- cookie-web-messages (src/privateNotes.js) serves them under
-- /messages/notes. They live apart from messages on purpose: nothing that
-- sends, quotes, forwards, indexes or summarises mail reads this table, so a
-- note cannot reach a recipient by way of one of those.
--
-- A note hangs off exactly one of the two. A message's note finds its
-- conversation through the message rather than keeping a second copy of the
-- thread. Both cascade: permanently deleting the mail takes its notes along.

BEGIN;

CREATE TABLE public.private_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  thread_id   uuid REFERENCES public.threads(id) ON DELETE CASCADE,
  message_id  uuid REFERENCES public.messages(id) ON DELETE CASCADE,
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT private_notes_one_subject CHECK (num_nonnulls(thread_id, message_id) = 1)
);

CREATE INDEX private_notes_thread_idx ON public.private_notes (thread_id)
  WHERE thread_id IS NOT NULL;
CREATE INDEX private_notes_message_idx ON public.private_notes (message_id)
  WHERE message_id IS NOT NULL;
CREATE INDEX private_notes_user_idx ON public.private_notes (user_id);

ALTER TABLE public.private_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.private_notes FROM PUBLIC, anon, authenticated;

COMMIT;
