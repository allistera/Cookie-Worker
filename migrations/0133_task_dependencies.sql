-- Task Dependencies: a task can be blocked by other tasks until they are
-- completed. A row says `task_id` waits on `blocker_id`. The link is kept
-- when the blocker is completed, so reopening it blocks the task again; a
-- task counts as blocked while any of its blockers is still open, which the
-- tasks Worker works out on read (cookie-web-tasks/src/taskDependencies.js).
-- Deleting either task removes the link.
BEGIN;

CREATE TABLE public.task_dependencies (
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  task_id    uuid NOT NULL REFERENCES public.task_items(id) ON DELETE CASCADE,
  blocker_id uuid NOT NULL REFERENCES public.task_items(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, blocker_id),
  CHECK (task_id <> blocker_id)
);
-- "What does this task block?", and the cascade from a deleted blocker.
CREATE INDEX task_dependencies_blocker_idx ON public.task_dependencies (blocker_id);
CREATE INDEX task_dependencies_user_idx ON public.task_dependencies (user_id);

ALTER TABLE public.task_dependencies ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.task_dependencies FROM anon, authenticated;

-- A link made or removed is part of the blocked task's history. It is written
-- as an 'edited' event whose one change is `blocked_by`, holding the other
-- task's title on the side that had it. Nothing is written when the blocked
-- task itself is being deleted (its own 'deleted' event says enough), and a
-- blocker that is already gone is named generically.
CREATE FUNCTION public.record_task_dependency_activity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  link public.task_dependencies;
  item public.task_items;
  blocker_title text;
BEGIN
  IF TG_OP = 'DELETE' THEN link := OLD; ELSE link := NEW; END IF;
  SELECT * INTO item FROM public.task_items WHERE id = link.task_id;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = link.user_id) THEN
    RETURN NULL;
  END IF;
  SELECT content INTO blocker_title FROM public.task_items WHERE id = link.blocker_id;
  blocker_title := coalesce(blocker_title, 'A deleted task');
  INSERT INTO public.task_activity (user_id, task_id, task_title, action, changes)
    VALUES (item.user_id, item.id, item.content, 'edited', jsonb_build_object('blocked_by',
      CASE WHEN TG_OP = 'DELETE'
        THEN jsonb_build_object('before', blocker_title, 'after', NULL)
        ELSE jsonb_build_object('before', NULL, 'after', blocker_title) END));
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.record_task_dependency_activity() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER task_dependencies_activity
  AFTER INSERT OR DELETE ON public.task_dependencies
  FOR EACH ROW EXECUTE FUNCTION public.record_task_dependency_activity();

-- What completing a blocker does to the tasks waiting on it.
--
-- A repeating task is never completed, only moved to its next day
-- (last_occurrence_completed_at changes), so a link to it would never
-- release: completing one occurrence removes the links it blocks with.
--
-- An ordinary completion keeps the link and, for each waiting task this was
-- the last open blocker of, writes an `unblocked_by` change to that task's
-- history.
CREATE FUNCTION public.release_task_dependencies() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.last_occurrence_completed_at IS NOT NULL
     AND NEW.last_occurrence_completed_at IS DISTINCT FROM OLD.last_occurrence_completed_at THEN
    DELETE FROM public.task_dependencies WHERE blocker_id = NEW.id;
  ELSIF OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL THEN
    INSERT INTO public.task_activity (user_id, task_id, task_title, action, changes)
      SELECT t.user_id, t.id, t.content, 'edited',
        jsonb_build_object('unblocked_by', jsonb_build_object('before', NULL, 'after', NEW.content))
      FROM public.task_dependencies d
      JOIN public.task_items t ON t.id = d.task_id
      WHERE d.blocker_id = NEW.id AND t.completed_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.task_dependencies o
          JOIN public.task_items b ON b.id = o.blocker_id
          WHERE o.task_id = d.task_id AND o.blocker_id <> NEW.id AND b.completed_at IS NULL);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.release_task_dependencies() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER task_items_release_dependencies
  AFTER UPDATE OF completed_at, last_occurrence_completed_at ON public.task_items
  FOR EACH ROW EXECUTE FUNCTION public.release_task_dependencies();

COMMIT;
