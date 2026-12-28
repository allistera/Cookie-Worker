-- A Space stores ordered references only. Resolve them against live owned
-- rows on read, so removing a Space never removes its source items.
BEGIN;

CREATE TABLE public.spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  icon text NOT NULL CHECK (char_length(icon) BETWEEN 1 AND 100),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 200),
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX spaces_owner_updated_idx ON public.spaces (user_id, updated_at DESC);
ALTER TABLE public.spaces ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.spaces FROM PUBLIC, anon, authenticated;

COMMIT;
