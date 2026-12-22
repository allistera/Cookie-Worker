-- Schedule changes take effect on a calendar date, so past streaks and
-- missed days can be reconstructed without generating a task per occurrence.
BEGIN;

CREATE TABLE public.task_habits (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  schedules  jsonb NOT NULL CHECK (jsonb_typeof(schedules) = 'array' AND jsonb_array_length(schedules) > 0),
  revision   integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX task_habits_owner_idx ON public.task_habits (user_id, created_at, id);

CREATE TABLE public.task_habit_completions (
  habit_id     uuid NOT NULL REFERENCES public.task_habits(id) ON DELETE CASCADE,
  day          date NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (habit_id, day)
);

ALTER TABLE public.task_habits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_habit_completions ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.task_habits, public.task_habit_completions FROM PUBLIC, anon, authenticated;

COMMIT;
