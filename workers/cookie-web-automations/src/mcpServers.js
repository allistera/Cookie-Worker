// The MCP servers Cookie can connect to, by the id the Connections directory
// in Cookie-Web gives each card. Built-in servers live here; custom servers
// added by a person live in public.custom_mcp_servers with ids of the form
// `mcp_<8 lowercase hex chars>`.

import { isPublicHostName } from '../../../shared/safe-https.js';

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   url: string,
 *   custom?: boolean,
 *   authMode?: 'none' | 'oauth' | 'token' | null,
 * }} McpServer
 */

/** @type {Record<string, McpServer>} */
export const MCP_SERVERS = {
  todoist: { id: 'todoist', name: 'Todoist', url: 'https://ai.todoist.net/mcp' },
};

export const COOKIE_CONNECTION = { id: 'cookie', name: 'Cookie' };

const CUSTOM_SERVER_ID = /^mcp_[0-9a-f]{8}$/;
const MAX_CUSTOM_NAME_LENGTH = 80;
const MAX_CUSTOM_URL_LENGTH = 500;

/** @param {unknown} id @returns {id is string} */
export function isCustomServerId(id) {
  return typeof id === 'string' && CUSTOM_SERVER_ID.test(id);
}

/** Generates a compact custom MCP server id (`mcp_<8 hex chars>`). */
export function generateCustomServerId() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `mcp_${hex}`;
}

/**
 * Validates and normalizes a user-supplied custom MCP server URL.
 * Rejects non-HTTPS URLs, embedded credentials, non-public hostnames, and
 * overly long addresses. Returns null when invalid.
 *
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function normalizeCustomServerUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (!isPublicHostName(parsed.hostname)) return null;
  parsed.hash = '';
  return parsed.href.length <= MAX_CUSTOM_URL_LENGTH ? parsed.href : null;
}

/**
 * Cleans an optional custom server name, falling back to a readable host name
 * derived from the server URL when omitted.
 *
 * @param {unknown} rawName
 * @param {string} url
 * @returns {string}
 */
export function cleanCustomServerName(rawName, url) {
  const explicit =
    typeof rawName === 'string' ? rawName.trim().slice(0, MAX_CUSTOM_NAME_LENGTH) : '';
  if (explicit) return explicit;
  try {
    const host = new URL(url).hostname.replace(/^(?:www|mcp)\./i, '');
    return host.slice(0, MAX_CUSTOM_NAME_LENGTH);
  } catch {
    return '';
  }
}
