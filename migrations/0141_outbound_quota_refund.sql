-- 0141_outbound_quota_refund.sql
-- Let a refunded per-minute send window hold zero sends.
--
-- outbound_email_quotas.send_count was CHECK (send_count BETWEEN 1 AND 10)
-- (0028), but every refund (refundOutboundEmailQuota in cookie-web-send's
-- outbound.js, and the out-of-office first-attempt rejection in
-- outOfOffice.js) sets GREATEST(send_count - 1, 0). Refunding the only send of
-- a minute therefore violated the CHECK: the immediate and scheduled send
-- paths logged and swallowed the error, so the slot stayed spent, and the
-- out-of-office rejection rolled back its whole bookkeeping transaction.
--
-- Zero is a real state, "no sends left charged to this minute", and the claim
-- already handles it: within the same window its upsert adds one to the
-- count, and an older window resets to one. This only widens the constraint
-- (an expand step: code from before and after accepts it).
BEGIN;

ALTER TABLE public.outbound_email_quotas
  DROP CONSTRAINT outbound_email_quotas_send_count_check,
  ADD CONSTRAINT outbound_email_quotas_send_count_check
    CHECK (send_count BETWEEN 0 AND 10);

COMMIT;
