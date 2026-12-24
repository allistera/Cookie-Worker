-- Persist whether an image attachment is referenced inline via cid: so the
-- attachment library listing never has to detoast and regex-scan m.body_html.
BEGIN;

ALTER TABLE public.attachments
  ADD COLUMN IF NOT EXISTS is_inline boolean NOT NULL DEFAULT false;

UPDATE public.attachments a
SET is_inline = true
FROM public.messages m
WHERE m.id = a.message_id
  AND a.content_type ILIKE 'image/%'
  AND m.body_html ~* '(src[[:space:]]*=[[:space:]]*|url[(])[[:space:]]*["'']?cid:';

COMMIT;
