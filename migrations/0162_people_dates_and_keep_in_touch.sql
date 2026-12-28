-- Birthdays and other dates worth remembering for a person, plus optional
-- "Keep in touch" reminder cadence and dismissal state on contact_insights.

BEGIN;

ALTER TABLE public.contact_insights
  ADD COLUMN keep_in_touch_days integer
    CHECK (keep_in_touch_days IS NULL OR keep_in_touch_days BETWEEN 7 AND 365),
  ADD COLUMN keep_in_touch_next_at date,
  ADD COLUMN keep_in_touch_dismissed_at timestamptz,
  ADD CONSTRAINT contact_insights_keep_in_touch_next_requires_days
    CHECK (keep_in_touch_next_at IS NULL OR keep_in_touch_days IS NOT NULL);

CREATE INDEX contact_insights_keep_in_touch_idx
  ON public.contact_insights (user_id, keep_in_touch_next_at)
  WHERE keep_in_touch_days IS NOT NULL;

CREATE TABLE public.contact_dates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  address        text NOT NULL,
  label          text NOT NULL,
  kind           text NOT NULL DEFAULT 'custom'
                   CHECK (kind IN ('birthday', 'anniversary', 'custom')),
  month          integer NOT NULL CHECK (month BETWEEN 1 AND 12),
  day            integer NOT NULL CHECK (day BETWEEN 1 AND 31),
  year           integer CHECK (year IS NULL OR year BETWEEN 1900 AND 2200),
  repeats_yearly boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (address = lower(btrim(address))),
  CHECK (char_length(address) <= 320),
  CHECK (char_length(btrim(label)) BETWEEN 1 AND 120)
);

CREATE INDEX contact_dates_user_address_idx
  ON public.contact_dates (user_id, address);

CREATE INDEX contact_dates_user_month_day_idx
  ON public.contact_dates (user_id, month, day);

ALTER TABLE public.contact_dates ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.contact_dates FROM PUBLIC, anon, authenticated;

COMMIT;
