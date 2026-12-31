-- 0168_recycle_bin_projects_and_attachments.sql
-- Lets a deleted project go to the Recycle Bin with its sub-projects and
-- tasks, and keeps the files attached to a deleted task's comments until the
-- entry is restored or deleted for good.
--
-- recycle_bin.object_key holds one file, but a task's thread can hold many.
-- Each gets a row here. findReference (cookie-web-tasks objectCleanup.js)
-- counts it as a live reference, and the trigger queues the file for deletion
-- when the row goes with its recycle_bin entry.
--
-- Additive. Apply it before deploying cookie-web-tasks from the same change;
-- merging to main runs it first.
BEGIN;

ALTER TABLE public.recycle_bin DROP CONSTRAINT recycle_bin_item_type_check;
ALTER TABLE public.recycle_bin ADD CONSTRAINT recycle_bin_item_type_check
  CHECK (item_type IN ('document', 'file', 'task', 'event', 'project'));

CREATE TABLE public.recycle_bin_attachments (
  object_key text PRIMARY KEY,
  recycle_bin_id uuid NOT NULL REFERENCES public.recycle_bin(id) ON DELETE CASCADE
);
CREATE INDEX recycle_bin_attachments_entry_idx
  ON public.recycle_bin_attachments (recycle_bin_id);

CREATE TRIGGER recycle_bin_attachments_cleanup
  AFTER DELETE OR UPDATE OF object_key ON public.recycle_bin_attachments
  FOR EACH ROW EXECUTE FUNCTION public.track_object_cleanup('r2', 'object_key');
CREATE TRIGGER recycle_bin_attachments_storage_guard
  BEFORE INSERT OR UPDATE OF object_key ON public.recycle_bin_attachments
  FOR EACH ROW EXECUTE FUNCTION public.track_object_cleanup('r2', 'object_key');

ALTER TABLE public.recycle_bin_attachments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.recycle_bin_attachments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.recycle_bin_attachments TO service_role;

COMMIT;
