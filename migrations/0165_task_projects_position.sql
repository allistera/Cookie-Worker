-- 0165_task_projects_position.sql
-- Drag-and-drop ordering for the Projects tree. Seed existing projects in their
-- previous alphabetical order per owner/parent so nothing visibly moves on
-- upgrade; new rows default to "now" so they append to the end.

BEGIN;

ALTER TABLE public.task_projects ADD COLUMN position double precision;

WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY user_id, parent_id
           ORDER BY name ASC, created_at ASC, id ASC
         ) * 1000.0 AS pos
  FROM public.task_projects
)
UPDATE public.task_projects p
SET position = ranked.pos
FROM ranked
WHERE p.id = ranked.id;

ALTER TABLE public.task_projects
  ALTER COLUMN position SET NOT NULL,
  ALTER COLUMN position SET DEFAULT extract(epoch from clock_timestamp());

COMMIT;
