-- Save to Documents: a file copied into the Documents tree from an email
-- attachment remembers where it came from, so it can link back to its email
-- and the same attachment is not saved into one folder twice.
--
-- The message is a real reference: deleting the email for good clears it and
-- leaves the file. The attachment id is kept as a plain value on purpose. The
-- attachment row goes with its message, and the id that stays behind is how a
-- file is still known to have come from an email that no longer exists.
BEGIN;

ALTER TABLE public.document_files
  ADD COLUMN source_attachment_id uuid,
  ADD COLUMN source_message_id uuid REFERENCES public.messages(id) ON DELETE SET NULL;

-- "Is this attachment already saved in that folder?", and the SET NULL from a
-- deleted message. Almost every file has no source, so only the ones that do
-- are indexed.
CREATE INDEX document_files_source_attachment_idx
  ON public.document_files (user_id, source_attachment_id)
  WHERE source_attachment_id IS NOT NULL;
CREATE INDEX document_files_source_message_idx
  ON public.document_files (source_message_id)
  WHERE source_message_id IS NOT NULL;

COMMIT;
