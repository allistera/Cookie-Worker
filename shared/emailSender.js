/**
 * Splits a configured sender, "Name <addr@example.com>" or a bare address.
 * @param {string} from
 * @returns {{name: string | null, address: string}}
 */
export function parseSender(from) {
  const match = /^(.*)<([^>]+)>\s*$/.exec(from);
  if (match) return { name: match[1].trim() || null, address: match[2].trim() };
  return { name: null, address: from.trim() };
}

/**
 * The same sender as Cloudflare's `send_email` binding takes it: an object
 * needs a name, so an address without one stays a plain string.
 * @param {string} from
 * @returns {string | EmailAddress}
 */
export function bindingSender(from) {
  const { name, address } = parseSender(from);
  const unquoted = name?.replace(/^"(.*)"$/, '$1');
  return unquoted ? { name: unquoted, email: address } : address;
}
