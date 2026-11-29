-- MCP connections: a person's sign-in to an MCP server Cookie can use, one
-- per server in cookie-web-automations' directory (src/mcpServers.js).
--
-- credentials is what Cookie presents to the server: an OAuth access and
-- refresh token with the client they were issued to, or a pasted token.
-- pending is an OAuth sign-in that has been started and not finished: the
-- PKCE verifier and the client registered for it. Both are JSON encrypted
-- with AES-256-GCM under the Worker's MCP_TOKEN_ENCRYPTION_KEY secret
-- (shared/token-crypto.js); the browser never receives either.
-- pending_state is that sign-in's OAuth state, kept readable so the callback
-- can be matched to its row.
--
-- Cookie-Worker reads and writes this through its own database role; no API
-- role gets access.
BEGIN;

CREATE TABLE public.mcp_connections (
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  server        text NOT NULL CHECK (length(server) BETWEEN 1 AND 60),
  auth          text CHECK (auth IN ('oauth', 'token')),
  credentials   text,
  pending       text,
  pending_state text,
  connected_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, server),
  CHECK ((credentials IS NULL) = (auth IS NULL)),
  CHECK ((pending IS NULL) = (pending_state IS NULL))
);

ALTER TABLE public.mcp_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.mcp_connections FROM PUBLIC, anon, authenticated;

COMMIT;
