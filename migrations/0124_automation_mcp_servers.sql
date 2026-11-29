-- The MCP connections an automation may use.
--
-- mcp_servers is a JSON array of server ids from cookie-web-automations'
-- directory (src/mcpServers.js), for example ["todoist"]. On a run, the
-- model is given the tools of each server named here beside Cookie's own,
-- through the owner's connection in mcp_connections. Empty, the default,
-- keeps a run to Cookie's own tools, so every existing automation carries on
-- as it was.
BEGIN;

ALTER TABLE public.automations
  ADD COLUMN mcp_servers jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(mcp_servers) = 'array');

COMMIT;
