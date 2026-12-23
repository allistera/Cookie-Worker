-- The timeline lists a person's document edits by time across every document.
BEGIN;

CREATE INDEX IF NOT EXISTS document_versions_user_time_idx
  ON public.document_versions (user_id, edited_at DESC);

COMMIT;
