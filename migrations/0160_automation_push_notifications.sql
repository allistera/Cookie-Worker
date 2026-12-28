-- Automation and assistant push notifications delivered via ntfy and/or
-- browser notifications. Keeps a short-lived queue for two-step browser
-- claim/ack so multiple open Cookie tabs never display duplicate pushes,
-- while WebSocket pings stay strictly content-free ({ op: 'PUSH', event_id }).
--
-- Purely additive: older Workers ignore the new table. Apply before deploying
-- cookie-web-notifications with /push and /push-event support.
BEGIN;

CREATE TABLE public.automation_push_events (
  event_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body           text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  path           text NOT NULL DEFAULT '/automations'
                 CHECK (length(path) BETWEEN 1 AND 500 AND left(path, 1) = '/' AND left(path, 2) <> '//'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  claim_token    uuid,
  claimed_until  timestamptz,
  shown_at       timestamptz
);

CREATE INDEX automation_push_events_user_idx
  ON public.automation_push_events (user_id, created_at DESC);
CREATE INDEX automation_push_events_expiry_idx
  ON public.automation_push_events (expires_at);

ALTER TABLE public.automation_push_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.automation_push_events FROM PUBLIC, anon, authenticated;

COMMIT;
