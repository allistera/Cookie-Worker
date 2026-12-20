-- What a Supabase project has before migration 0001 runs, for the disposable
-- test server: the API roles, the extensions schema with pgvector, and the
-- auth and realtime objects the migrations and their triggers call. Run once
-- per database, before migrations/migrate.sh; the roles are server-wide.
-- Never run this against a real database.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END $$;

-- Supabase installs extensions into their own schema and puts it on the
-- search path of the role the migrations run as.
CREATE SCHEMA IF NOT EXISTS extensions;
DO $$
BEGIN
  EXECUTE format('ALTER ROLE %I SET search_path = "$user", public, extensions', current_user);
END $$;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
CREATE EXTENSION IF NOT EXISTS vector SCHEMA extensions;

-- Supabase Auth: only auth.jwt() is used, by the Realtime policy in 0105. The
-- claims come from a session setting a test can set.
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;

-- Supabase Realtime. realtime.send records each broadcast in realtime.pings
-- so a test can assert what a trigger sent. realtime.messages is owned by
-- Supabase, which enables RLS on it and refuses ALTER TABLE from the
-- project's postgres role; the event trigger stands in for that refusal.
CREATE SCHEMA IF NOT EXISTS realtime;
GRANT USAGE ON SCHEMA realtime TO anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS realtime.pings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payload jsonb,
  event text,
  topic text,
  private boolean
);
CREATE OR REPLACE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)
  RETURNS void
  LANGUAGE sql
  AS $$ INSERT INTO realtime.pings (payload, event, topic, private) VALUES (payload, event, topic, private) $$;
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT current_setting('realtime.topic', true) $$;
CREATE TABLE IF NOT EXISTS realtime.messages (extension text);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON realtime.messages TO anon, authenticated;

CREATE OR REPLACE FUNCTION realtime.reject_managed_alter() RETURNS event_trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  command record;
BEGIN
  FOR command IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
    IF command.object_identity = 'realtime.messages' AND command.command_tag = 'ALTER TABLE' THEN
      RAISE EXCEPTION 'must be owner of table messages' USING ERRCODE = '42501';
    END IF;
  END LOOP;
END $$;
DROP EVENT TRIGGER IF EXISTS reject_managed_realtime_alter;
CREATE EVENT TRIGGER reject_managed_realtime_alter ON ddl_command_end
  WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION realtime.reject_managed_alter();
