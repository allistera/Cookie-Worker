-- Custom MCP servers: user-added remote MCP endpoints connected by HTTPS URL.
-- Built-in servers stay in cookie-web-automations' directory (src/mcpServers.js);
-- custom servers carry an id of the form `mcp_<8 hex chars>` so they fit inside
-- mcp_connections.server and OpenAI tool name prefixes (`<id>__<tool>`).
--
-- Credentials (OAuth tokens or pasted access tokens) continue to live encrypted
-- in public.mcp_connections keyed by (user_id, server). Servers with
-- auth_mode = 'none' need no credentials row.
BEGIN;

CREATE TABLE public.custom_mcp_servers (
  id         text NOT NULL CHECK (id ~ '^mcp_[0-9a-f]{8}$'),
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  url        text NOT NULL CHECK (length(url) BETWEEN 8 AND 500 AND url LIKE 'https://%'),
  auth_mode  text CHECK (auth_mode IN ('none', 'oauth', 'token')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, url)
);

ALTER TABLE public.custom_mcp_servers ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.custom_mcp_servers FROM PUBLIC, anon, authenticated;

COMMIT;
