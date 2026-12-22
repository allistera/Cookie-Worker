-- Rule actions: a mail rule can run several actions, not just one tag or
-- "mark done". This is the schema for it; the Worker code lands after.
--
--   label_rule_actions   a rule's actions, one row each: apply_label, mark_done,
--                        star, set_category, snooze, set_expiry, create_task,
--                        send_push. A CHECK ties each type to exactly its own
--                        parameter columns. Several apply_label actions are
--                        allowed (each a different label); every other type
--                        may appear once per rule.
--   label_rules.time_zone      the IANA zone snooze wake times and "today" for
--                              tasks are worked out in. Existing rules get UTC.
--   messages.rule_expiry_type  the expiry type a rule's set_expiry action gave
--                              the message. message_expiry_due_batch prefers it
--                              to the classifier's message_ai.expiry_type, so a
--                              rule can make mail expire that the classifier
--                              left alone. Paper Trail mail is still never
--                              expired.
--   *_notification_events.force_notify  a send_push action marks its event so
--                                       the notification queries let it through
--                                       the usual per-thread and category checks.
--   rule_task_followups  a create_task action holds a row per (message, action)
--                        until the spam verdict is known; unique so a retried
--                        enrichment creates one task.
--
-- label_rules.action and label_id stay, mirrored by the Worker on every write
-- ('mark_done' if the rule has that action, else 'apply_label'; label_id is the
-- first apply_label's label, or NULL), so Workers built before this keep
-- working. To allow that mirror, label_rules_action_label_ck goes (an
-- apply_label mirror may now have no label) and the label_id foreign key
-- becomes ON DELETE SET NULL: with 0029's CASCADE, deleting the first tag's
-- label would delete a whole multi-action rule. Deleting a label now removes
-- only its action row (label_rule_actions.label_id cascades) and nulls the
-- mirror. Existing rules are backfilled with one action each.
--
-- Deploy: Workers built before it keep working, but it is not purely
-- additive. Moving the label_id foreign key from CASCADE to SET NULL changes
-- what deleting a label does: the rule is no longer deleted with it, and is
-- left without that label's action (a rule whose only action that was keeps
-- existing and does nothing). Apply it first, then deploy cookie-web-labels,
-- mail-app-ingest, cookie-web-notifications and cookie-web-ai, in that order:
-- the old labels PATCH writes only the legacy columns, which the new ingest
-- no longer reads for a rule that has action rows.
BEGIN;

ALTER TABLE public.label_rules
  ADD COLUMN time_zone text NOT NULL DEFAULT 'UTC'
    CHECK (length(time_zone) BETWEEN 1 AND 100),
  DROP CONSTRAINT label_rules_action_label_ck,
  DROP CONSTRAINT label_rules_label_id_fkey,
  ADD CONSTRAINT label_rules_label_id_fkey
    FOREIGN KEY (label_id) REFERENCES public.labels(id) ON DELETE SET NULL;

CREATE TABLE public.label_rule_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id     uuid NOT NULL REFERENCES public.label_rules(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN (
                'apply_label', 'mark_done', 'star', 'set_category',
                'snooze', 'set_expiry', 'create_task', 'send_push')),
  label_id    uuid REFERENCES public.labels(id) ON DELETE CASCADE,
  category_id uuid REFERENCES public.email_categories(id) ON DELETE CASCADE,
  days        int CHECK (days BETWEEN 1 AND 30),
  expiry_type text CHECK (expiry_type IN ('code', 'promotion', 'other')),
  task_due    text CHECK (task_due IN ('today', 'none')),
  position    int NOT NULL DEFAULT 0,
  CONSTRAINT label_rule_actions_params_ck CHECK (
    CASE type
      WHEN 'apply_label' THEN label_id IS NOT NULL AND category_id IS NULL
        AND days IS NULL AND expiry_type IS NULL AND task_due IS NULL
      WHEN 'set_category' THEN category_id IS NOT NULL AND label_id IS NULL
        AND days IS NULL AND expiry_type IS NULL AND task_due IS NULL
      WHEN 'snooze' THEN days IS NOT NULL AND label_id IS NULL
        AND category_id IS NULL AND expiry_type IS NULL AND task_due IS NULL
      WHEN 'set_expiry' THEN expiry_type IS NOT NULL AND label_id IS NULL
        AND category_id IS NULL AND days IS NULL AND task_due IS NULL
      WHEN 'create_task' THEN task_due IS NOT NULL AND label_id IS NULL
        AND category_id IS NULL AND days IS NULL AND expiry_type IS NULL
      ELSE label_id IS NULL AND category_id IS NULL
        AND days IS NULL AND expiry_type IS NULL AND task_due IS NULL
    END
  )
);

CREATE UNIQUE INDEX label_rule_actions_once_idx
  ON public.label_rule_actions (rule_id, type) WHERE type <> 'apply_label';
CREATE UNIQUE INDEX label_rule_actions_label_idx
  ON public.label_rule_actions (rule_id, label_id) WHERE label_id IS NOT NULL;
CREATE INDEX label_rule_actions_position_idx
  ON public.label_rule_actions (rule_id, position);

-- label_id and category_id are cascade targets; index them so deleting a label
-- or category does not scan every action.
CREATE INDEX label_rule_actions_category_cascade_idx
  ON public.label_rule_actions (category_id) WHERE category_id IS NOT NULL;
CREATE INDEX label_rule_actions_label_cascade_idx
  ON public.label_rule_actions (label_id) WHERE label_id IS NOT NULL;

INSERT INTO public.label_rule_actions (rule_id, type, label_id, position)
SELECT id, action, label_id, 0 FROM public.label_rules;

ALTER TABLE public.messages
  ADD COLUMN rule_expiry_type text CHECK (rule_expiry_type IN ('code', 'promotion', 'other'));

ALTER TABLE public.browser_notification_events
  ADD COLUMN force_notify boolean NOT NULL DEFAULT false;
ALTER TABLE public.ntfy_notification_events
  ADD COLUMN force_notify boolean NOT NULL DEFAULT false;

CREATE TABLE public.rule_task_followups (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  action_id  uuid NOT NULL REFERENCES public.label_rule_actions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, action_id)
);

CREATE INDEX rule_task_followups_created_idx ON public.rule_task_followups (created_at);
CREATE INDEX rule_task_followups_action_idx ON public.rule_task_followups (action_id);
CREATE INDEX rule_task_followups_user_idx ON public.rule_task_followups (user_id);

ALTER TABLE public.label_rule_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rule_task_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.label_rule_actions, public.rule_task_followups
  FROM anon, authenticated;

-- 0138's body, with the type read as COALESCE(m.rule_expiry_type, ai.expiry_type)
-- in the WHERE and the preference lookup. The Paper Trail exclusion stays.
CREATE OR REPLACE FUNCTION public.message_expiry_due_batch(p_user_id uuid, p_message_ids uuid[])
RETURNS TABLE (message_id uuid, due_at timestamptz)
LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT mail.id, GREATEST(
           mail.arrived_at + make_interval(days => setting.days),
           -- A day's notice when the days were changed or the mail was
           -- classified late, so nothing goes before its notice could be seen.
           setting.days_changed_at + interval '1 day',
           mail.processed_at + interval '1 day'
         )
  FROM (
    SELECT m.id, m.thread_id, m.user_id, ai.processed_at,
           COALESCE(m.released_at, m.created_at) AS arrived_at,
           u.prefs -> 'emailExpiry' -> COALESCE(m.rule_expiry_type, ai.expiry_type) AS pref
    FROM (SELECT DISTINCT wanted.id FROM pg_catalog.unnest(p_message_ids) AS wanted(id)) ids
    JOIN public.messages m ON m.id = ids.id AND m.user_id = p_user_id
    JOIN public.message_ai ai ON ai.message_id = m.id
    JOIN public.users u ON u.id = m.user_id
    WHERE COALESCE(m.rule_expiry_type, ai.expiry_type) IS NOT NULL
      AND ai.spam_verdict IS DISTINCT FROM 'spam'
      AND m.screening_status = 'allowed'
      AND m.scheduled_for IS NULL
      AND NOT m.is_kept AND NOT m.is_starred AND NOT m.is_sent AND NOT m.is_deleted
  ) mail
  -- CASE, so a malformed preference reads as unset instead of failing the
  -- cast, and with it the whole sweep.
  CROSS JOIN LATERAL (
    SELECT
      mail.pref -> 'enabled' = 'true'::jsonb AS enabled,
      CASE WHEN jsonb_typeof(mail.pref -> 'days') = 'number'
           THEN LEAST(365, GREATEST(1, floor((mail.pref ->> 'days')::numeric)))::int
      END AS days,
      -- Bounded like days: to_timestamp() raises on a number out of range.
      CASE WHEN jsonb_typeof(mail.pref -> 'enabledAt') = 'number'
            AND (mail.pref ->> 'enabledAt')::numeric BETWEEN 0 AND 32503680000
           THEN to_timestamp((mail.pref ->> 'enabledAt')::double precision)
      END AS enabled_at,
      CASE WHEN jsonb_typeof(mail.pref -> 'daysChangedAt') = 'number'
            AND (mail.pref ->> 'daysChangedAt')::numeric BETWEEN 0 AND 32503680000
           THEN to_timestamp((mail.pref ->> 'daysChangedAt')::double precision)
      END AS days_changed_at
  ) setting
  WHERE setting.enabled
    AND setting.days IS NOT NULL
    AND mail.arrived_at >= setting.enabled_at
    -- A conversation the owner wrote in, or is writing in.
    AND NOT EXISTS (
      SELECT 1 FROM public.messages sent
      WHERE sent.thread_id = mail.thread_id AND sent.user_id = mail.user_id AND sent.is_sent
    )
    AND NOT EXISTS (SELECT 1 FROM public.drafts d WHERE d.reply_to_message_id = mail.id)
    AND NOT EXISTS (SELECT 1 FROM public.scheduled_sends s WHERE s.reply_to_message_id = mail.id)
    AND NOT EXISTS (SELECT 1 FROM public.private_notes n WHERE n.thread_id = mail.thread_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.private_notes n
      JOIN public.messages noted ON noted.id = n.message_id
      WHERE noted.thread_id = mail.thread_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.message_labels ml
      JOIN public.labels l ON l.id = ml.label_id
      WHERE ml.message_id = mail.id AND l.name = 'Paper Trail' AND l.kind = 'system'
    )
    -- Something Cookie is tracking for the owner hangs off this message.
    AND NOT EXISTS (
      SELECT 1 FROM public.commitments c WHERE c.message_id = mail.id AND c.status = 'open'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.calendar_invitations i WHERE i.message_id = mail.id
    );
END;

REVOKE ALL ON FUNCTION public.message_expiry_due_batch(uuid, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.message_expiry_due_batch(uuid, uuid[])
  TO service_role;

COMMIT;
