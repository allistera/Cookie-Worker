-- 0164_recycle_bin.sql
-- Unified Recycle Bin across emails, documents, uploaded files, tasks, and
-- calendar events, with 30-day retention before automatic purge.
--
-- Emails already soft-delete in place via messages.is_deleted; this migration
-- adds messages.deleted_at (maintained automatically by trigger) so the
-- recycle bin can sort and expire deleted mail alongside other items.
--
-- Documents, uploaded files, tasks (with descendant sub-tasks), and calendar
-- events snapshot their full row into recycle_bin when deleted, keeping live
-- tables and queries across every Worker completely free of deleted rows.
-- Uploaded files keep their R2 object_key live while held in recycle_bin;
-- deleting or expiring the recycle_bin row queues durable R2 object cleanup.

BEGIN;

ALTER TABLE public.messages ADD COLUMN deleted_at timestamptz;

UPDATE public.messages
SET deleted_at = COALESCE(expired_at, sent_at, now())
WHERE is_deleted AND deleted_at IS NULL;

CREATE INDEX messages_user_deleted_at_idx
  ON public.messages (user_id, deleted_at DESC)
  WHERE is_deleted;

CREATE FUNCTION public.messages_track_deleted_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.is_deleted AND NOT OLD.is_deleted THEN
    NEW.deleted_at := COALESCE(NEW.deleted_at, now());
  ELSIF NOT NEW.is_deleted AND OLD.is_deleted THEN
    NEW.deleted_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messages_track_deleted_at
  BEFORE UPDATE OF is_deleted ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.messages_track_deleted_at();

CREATE TABLE public.recycle_bin (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  item_type text NOT NULL CHECK (item_type IN ('document', 'file', 'task', 'event')),
  original_id uuid NOT NULL,
  title text NOT NULL,
  subtitle text NOT NULL DEFAULT '',
  object_key text,
  payload jsonb NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days')
);

CREATE INDEX recycle_bin_user_deleted_idx
  ON public.recycle_bin (user_id, deleted_at DESC);
CREATE INDEX recycle_bin_user_type_deleted_idx
  ON public.recycle_bin (user_id, item_type, deleted_at DESC);
CREATE INDEX recycle_bin_expires_idx
  ON public.recycle_bin (expires_at);
CREATE INDEX recycle_bin_object_key_idx
  ON public.recycle_bin (object_key)
  WHERE object_key IS NOT NULL;

CREATE TRIGGER recycle_bin_cleanup
  AFTER DELETE OR UPDATE OF object_key ON public.recycle_bin
  FOR EACH ROW EXECUTE FUNCTION public.track_object_cleanup('r2', 'object_key');
CREATE TRIGGER recycle_bin_storage_guard
  BEFORE INSERT OR UPDATE OF object_key ON public.recycle_bin
  FOR EACH ROW EXECUTE FUNCTION public.track_object_cleanup('r2', 'object_key');

ALTER TABLE public.recycle_bin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.recycle_bin FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.recycle_bin TO service_role;
REVOKE ALL ON FUNCTION public.messages_track_deleted_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.messages_track_deleted_at() TO service_role;

COMMIT;
