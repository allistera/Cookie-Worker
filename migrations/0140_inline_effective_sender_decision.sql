-- effective_sender_decision: inlinable again, without the search-path risk.
--
-- 0090 dropped the function's SET search_path so the planner could inline it:
-- a SQL function with a SET clause is opaque to the planner, so every call is
-- a separate execution of its body. It is called per row, as a LATERAL join or
-- a NOT EXISTS subquery, by the every-minute ntfy dispatch and the per-event
-- browser claim (cookie-web-notifications), the sender block/accept
-- disposition over a sender's mail (cookie-web-emails), the blocked-mail
-- retention sweep (mail-app-ingest), and once per arriving message by the
-- screen_incoming_sender trigger. 0109 then pinned search_path = pg_catalog,
-- public as hardening, which silently undid the inlining.
--
-- Measured on a seeded database (PR description): single lookups and the
-- arrival trigger, whose arguments the planner can now fold into the body,
-- run 4-10x faster; per-row callers gain most when the owner has few
-- decisions, and are bound by the scan of the owner's decisions when there
-- are thousands.
--
-- Both are kept here. The SET clause goes (CREATE OR REPLACE replaces the
-- whole definition, so proconfig is cleared), and the body no longer depends
-- on the caller's search_path, which an inlined body is parsed under:
--   - the one table is written public.sender_decisions;
--   - every function is pg_catalog-qualified (position(... IN ...) is now
--     pg_catalog.strpos, the same function);
--   - every operator is written OPERATOR(pg_catalog.x). Unqualified, an
--     operator resolves through the caller's path, and for a caller that
--     lists public before pg_catalog an exact-type = or || planted in public,
--     by any role that can create there, would win.
-- (The pg_catalog-first default path already protected most callers; this
-- makes the result independent of the caller's path, as the SET clause did.)
-- The body stays a string, not BEGIN ATOMIC as 0138's are, so that it keeps
-- resolving public.sender_decisions by name at call time as it always has.
--
-- Unchanged: signature, result, LANGUAGE sql, STABLE, SECURITY INVOKER, not
-- STRICT (a strict set-returning function is not inlined), owner and grants
-- (EXECUTE for service_role only; CREATE OR REPLACE keeps them). Supabase's
-- function_search_path_mutable advisor will flag the function again; it
-- checks for a SET clause and cannot see that every name is qualified.
--
-- Deploy: no Worker changes. The callers' SQL is unchanged and runs on either
-- definition.
BEGIN;

CREATE OR REPLACE FUNCTION public.effective_sender_decision(p_user_id uuid, p_from_address text)
RETURNS TABLE (address text, decision text)
LANGUAGE sql STABLE AS $$
  SELECT d.address, d.decision
  FROM (SELECT pg_catalog.lower(pg_catalog.btrim(p_from_address)) AS sender) s
  CROSS JOIN LATERAL (SELECT pg_catalog.regexp_replace(s.sender, '^.*@', '') AS domain) dm
  JOIN public.sender_decisions d ON d.user_id OPERATOR(pg_catalog.=) p_user_id
  WHERE d.address OPERATOR(pg_catalog.=) s.sender
     OR (pg_catalog.left(d.address, 1) OPERATOR(pg_catalog.=) '@'
         AND pg_catalog.strpos(s.sender, '@') OPERATOR(pg_catalog.>) 0 AND (
           dm.domain OPERATOR(pg_catalog.=) pg_catalog.substr(d.address, 2)
           OR pg_catalog.right(dm.domain, pg_catalog.length(d.address))
              OPERATOR(pg_catalog.=) ('.' OPERATOR(pg_catalog.||) pg_catalog.substr(d.address, 2))))
  ORDER BY (d.address OPERATOR(pg_catalog.=) s.sender) DESC, pg_catalog.length(d.address) DESC
  LIMIT 1
$$;

COMMIT;
