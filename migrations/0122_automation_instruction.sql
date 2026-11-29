-- Automations run by a model: each one is an AI Task and a cron schedule.
--
-- instruction is the AI Task, the words a model is given on every run with
-- Cookie's task tools (cookie-web-automations' src/agent.js). trigger is now
-- {"type": "cron", "expression": "<five cron fields>", "timeZone": "<IANA
-- zone>"}; the Worker still reads the two shapes stored before, so no trigger
-- is rewritten here.
--
-- The automations that exist were fixed jobs named by handler. Each gets the
-- task that asks for the same work, so it carries on doing it. handler stays
-- as what tells the two automations Cookie sets up itself apart (system);
-- one a person creates is 'agent'.
BEGIN;

ALTER TABLE public.automations
  ADD COLUMN instruction text NOT NULL DEFAULT '' CHECK (length(instruction) <= 2000);

UPDATE public.automations
SET instruction = CASE handler
  WHEN 'reschedule_overdue' THEN 'Move every overdue task to today.'
  WHEN 'todoist_sync' THEN 'Sync my Todoist account with Cookie.'
  WHEN 'ai_today' THEN 'Rebuild AI Today.'
  ELSE instruction
END
WHERE instruction = '';

COMMIT;
