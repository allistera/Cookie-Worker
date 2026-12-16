-- Keep extraction independent of read/archive and "remind me if no reply".
-- A scan records even negative results without writing to the mail itself.
BEGIN;

CREATE TABLE public.commitment_scans (
  message_id uuid PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE,
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.commitments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  quote text NOT NULL CHECK (length(quote) BETWEEN 1 AND 500),
  due_on date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'dismissed')),
  completed_by uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, quote)
);

CREATE INDEX commitments_user_status_idx ON public.commitments (user_id, status, due_on);
CREATE INDEX commitments_completion_idx ON public.commitments (completed_by) WHERE completed_by IS NOT NULL;
CREATE INDEX messages_commitment_candidates_idx ON public.messages (user_id, created_at DESC)
  WHERE NOT is_deleted AND screening_status = 'allowed';

ALTER TABLE public.commitments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commitment_scans ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON public.commitments, public.commitment_scans FROM PUBLIC, anon, authenticated;

COMMIT;
