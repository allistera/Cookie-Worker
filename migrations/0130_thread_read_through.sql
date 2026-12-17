-- How far the owner has read each conversation, so the reader can show only
-- what arrived since. It is the arrival time of the newest message they have
-- seen, not the time they looked: a message that lands while the conversation
-- is open must still count as new. messages.is_unread cannot answer this, since
-- rules and bulk actions clear it on mail nobody opened.
-- NULL means the conversation has not been opened since this column was added.
--
-- A message held or blocked by sender screening is left out of its
-- conversation, which can be read past it meanwhile. It arrives there when it
-- is released, so released_at then stands in for created_at.
BEGIN;

ALTER TABLE public.threads ADD COLUMN read_through_at timestamptz;
ALTER TABLE public.messages ADD COLUMN released_at timestamptz;

CREATE FUNCTION public.stamp_message_released_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.released_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.stamp_message_released_at() FROM PUBLIC, anon, authenticated;

-- A trigger, so accepting a sender, restoring one message and turning
-- screening off all record it.
CREATE TRIGGER messages_stamp_released_at
  BEFORE UPDATE OF screening_status ON public.messages
  FOR EACH ROW
  WHEN (OLD.screening_status <> 'allowed' AND NEW.screening_status = 'allowed')
  EXECUTE FUNCTION public.stamp_message_released_at();

COMMIT;
