-- Persist whether an attachment is a picture shown inside its email's body
-- (cid:), so the attachment library never has to detoast and regex-scan
-- m.body_html on a read.
--
-- A trigger sets it, not the writers: ingest and sent copies both insert
-- attachments, and Workers deployed before this migration keep inserting
-- until they are redeployed. Every writer inserts the message first and
-- nothing rewrites a stored body, so the value never goes stale.
--
-- 0155 fills in existing rows in its own transaction, so this one holds the
-- ACCESS EXCLUSIVE lock on attachments only for catalogue changes.
BEGIN;

ALTER TABLE public.attachments
  ADD COLUMN IF NOT EXISTS is_inline boolean NOT NULL DEFAULT false;

-- The one definition of "this HTML shows a cid: picture", shared with 0155.
CREATE FUNCTION public.html_shows_cid_image(html text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT COALESCE(html ~* '(src[[:space:]]*=|url[(])[[:space:]]*["'']?cid:', false)
$$;

CREATE FUNCTION public.set_attachment_is_inline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.is_inline := COALESCE(
    (SELECT public.html_shows_cid_image(m.body_html)
     FROM public.messages m WHERE m.id = NEW.message_id),
    false
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER attachments_set_is_inline BEFORE INSERT ON public.attachments
  FOR EACH ROW WHEN (NEW.content_type ILIKE 'image/%')
  EXECUTE FUNCTION public.set_attachment_is_inline();

COMMIT;
