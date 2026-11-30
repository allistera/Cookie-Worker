BEGIN;

ALTER TABLE public.automations
  ADD COLUMN use_cookie_mcp boolean NOT NULL DEFAULT true;

COMMIT;
