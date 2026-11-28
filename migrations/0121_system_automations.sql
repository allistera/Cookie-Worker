-- System automations: scheduled jobs Cookie already ran for a person (the
-- Todoist sync, the AI Today refresh), now run by the automations Worker like
-- any other automation, with a record of each run.
--
-- A system automation is not created or edited through the Automations API.
-- cookie-web-automations keeps one per person and job in step with the
-- setting that owns its schedule: todoist_connections for the Todoist sync,
-- users.prefs -> 'enrichmentSettings' for AI Today. The unique index lets
-- that upkeep insert without a race creating a second row.
BEGIN;

ALTER TABLE public.automations
  ADD COLUMN system boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX automations_system_handler_key
  ON public.automations (user_id, handler) WHERE system;

COMMIT;
