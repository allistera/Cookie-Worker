-- Read Later keeps a reference to a newsletter or to a link in that issue.
-- Permanent deletion of the source also removes any private tracking URLs.
BEGIN;

CREATE TABLE public.read_later (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message_id  uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  url         text NOT NULL DEFAULT '' CHECK (length(url) <= 8192),
  title       text NOT NULL DEFAULT '' CHECK (length(title) <= 500),
  saved_at    timestamptz(3) NOT NULL DEFAULT now()
);

-- The empty URL denotes the whole message. Index a fixed-size digest so even
-- long newsletter redirect URLs fit in a btree entry.
CREATE UNIQUE INDEX read_later_item_idx ON public.read_later (message_id, md5(url));
CREATE INDEX read_later_owner_idx ON public.read_later (user_id, saved_at DESC, id DESC);

ALTER TABLE public.read_later ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.read_later FROM PUBLIC, anon, authenticated;

COMMIT;
