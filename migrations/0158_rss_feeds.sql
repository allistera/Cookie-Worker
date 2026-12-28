-- RSS and Atom feeds followed in Settings -> RSS feeds so sites without a
-- newsletter appear in The Feed beside the day's newsletters.
--
--   rss_feeds       one row per followed feed URL per user, with its parsed
--                   title, optional homepage link, and sync state (ETag,
--                   Last-Modified, last_fetched_at, last_error).
--   rss_feed_items  posts fetched from those feeds, scoped to the owning user.
--                   Kept separate from messages so blog posts never appear in
--                   Inbox, Search, Spam, or AI sorting.
--
-- Purely additive: older Workers ignore both tables. Apply before deploying
-- cookie-web-messages with the /messages/feeds and /messages/feed-items routes.
BEGIN;

CREATE TABLE public.rss_feeds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  url             text NOT NULL CHECK (length(url) BETWEEN 1 AND 2000 AND url ~ '^https://'),
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  site_url        text CHECK (site_url IS NULL OR (length(site_url) <= 2000 AND site_url ~ '^https?://')),
  etag            text CHECK (etag IS NULL OR length(etag) <= 500),
  last_modified   text CHECK (last_modified IS NULL OR length(last_modified) <= 500),
  last_fetched_at timestamptz,
  last_error      text CHECK (last_error IS NULL OR length(last_error) <= 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, url)
);

CREATE INDEX rss_feeds_user_idx ON public.rss_feeds (user_id, created_at, id);
CREATE INDEX rss_feeds_due_idx ON public.rss_feeds (last_fetched_at ASC NULLS FIRST, id);

CREATE TABLE public.rss_feed_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  feed_id      uuid NOT NULL REFERENCES public.rss_feeds(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  guid         text NOT NULL CHECK (length(guid) BETWEEN 1 AND 1000),
  url          text NOT NULL CHECK (length(url) BETWEEN 1 AND 4000 AND url ~ '^https?://'),
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  author       text CHECK (author IS NULL OR length(author) <= 200),
  summary      text NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  content_html text CHECK (content_html IS NULL OR length(content_html) <= 100000),
  published_at timestamptz NOT NULL,
  is_read      boolean NOT NULL DEFAULT false,
  is_done      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (feed_id, guid)
);

CREATE INDEX rss_feed_items_user_published_idx
  ON public.rss_feed_items (user_id, published_at DESC, id DESC);
CREATE INDEX rss_feed_items_feed_idx ON public.rss_feed_items (feed_id);

ALTER TABLE public.rss_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rss_feed_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.rss_feeds, public.rss_feed_items
  FROM anon, authenticated;

COMMIT;
