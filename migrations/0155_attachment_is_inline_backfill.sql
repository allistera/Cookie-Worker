-- Fills in attachments.is_inline (0154) for rows stored before its trigger.
-- Takes row locks only, so ingest and reads carry on while it runs.
--
-- DEPLOY NOTE: on 2026-12-24 production held about 800 attachments and the
-- same match took half a second. If the table has grown past what fits the
-- runner's statement timeout, run this UPDATE by hand in batches first; the
-- NOT is_inline test then leaves nothing for it to do.
BEGIN;

UPDATE public.attachments a
SET is_inline = true
FROM public.messages m
WHERE m.id = a.message_id
  AND NOT a.is_inline
  AND a.content_type ILIKE 'image/%'
  AND public.html_shows_cid_image(m.body_html);

COMMIT;
