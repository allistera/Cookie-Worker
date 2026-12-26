-- Drops Supabase Realtime broadcast triggers, functions, and policies now that
-- Cookie-Web uses cookie-web-notifications' InboxHub Durable Object WebSockets
-- (Cookie-Worker#212, Cookie-Web#304).
--
-- Keeps notify_inbox_changed() on AFTER INSERT solely to enqueue
-- browser_notification_events and ntfy_notification_events rows for allowed,
-- unmuted inbound mail.

BEGIN;

CREATE OR REPLACE FUNCTION public.notify_inbox_changed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  thread_muted boolean;
BEGIN
  IF TG_OP = 'INSERT' AND NOT NEW.is_sent AND NEW.screening_status = 'allowed' THEN
    BEGIN
      SELECT t.is_muted INTO thread_muted FROM public.threads t
        WHERE t.id = NEW.thread_id AND t.user_id = NEW.user_id FOR SHARE;
      IF NOT COALESCE(thread_muted, false) THEN
        INSERT INTO public.browser_notification_events (user_id, message_id)
          VALUES (NEW.user_id, NEW.id);
        INSERT INTO public.ntfy_notification_events (user_id, message_id)
          SELECT NEW.user_id, NEW.id WHERE EXISTS (
            SELECT 1 FROM public.ntfy_subscriptions WHERE user_id = NEW.user_id AND enabled
          ) ON CONFLICT (message_id) DO NOTHING;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.notify_inbox_changed() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS messages_notify_inbox_updated ON public.messages;
DROP TRIGGER IF EXISTS messages_notify_inbox_deleted ON public.messages;
DROP FUNCTION IF EXISTS public.notify_inbox_updated_statement();
DROP FUNCTION IF EXISTS public.notify_inbox_deleted_statement();

DO $$
BEGIN
  IF to_regclass('realtime.messages') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS cookie_inbox_broadcast_receive ON realtime.messages';
  END IF;
  DROP FUNCTION IF EXISTS public.inbox_topic_for_auth_subject();
END $$;

COMMIT;
