-- Commitments in Tasks: a commitment found in mail can become a task. The
-- task remembers it, so Today, Upcoming and the calendar show the task in
-- its place, and one commitment never becomes two tasks. Deleting the
-- commitment leaves the task, without the link; deleting the task brings the
-- commitment back on its day.
BEGIN;

ALTER TABLE public.task_items
  ADD COLUMN source_commitment_id uuid REFERENCES public.commitments(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX task_items_source_commitment_idx ON public.task_items (source_commitment_id)
  WHERE source_commitment_id IS NOT NULL;

-- Completing the task completes the promise, and reopening it reopens it,
-- however the task was completed: in Cookie, through Todoist sync or in bulk.
-- A dismissed commitment stays dismissed.
CREATE OR REPLACE FUNCTION public.sync_commitment_from_task()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.completed_at IS NOT NULL THEN
    UPDATE public.commitments
       SET status = 'completed', completed_by = NULL, updated_at = now()
     WHERE id = NEW.source_commitment_id AND user_id = NEW.user_id AND status = 'open';
  ELSE
    UPDATE public.commitments
       SET status = 'open', completed_by = NULL, updated_at = now()
     WHERE id = NEW.source_commitment_id AND user_id = NEW.user_id AND status = 'completed';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER task_items_sync_commitment
  AFTER UPDATE OF completed_at ON public.task_items
  FOR EACH ROW
  WHEN (NEW.source_commitment_id IS NOT NULL
        AND OLD.completed_at IS DISTINCT FROM NEW.completed_at)
  EXECUTE FUNCTION public.sync_commitment_from_task();

REVOKE ALL ON FUNCTION public.sync_commitment_from_task() FROM PUBLIC, anon, authenticated;

COMMIT;
