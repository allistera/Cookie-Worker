/**
 * Clones a Response with `Cache-Control: private, no-store`.
 * @param {Response} response
 */
export function noStore(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  return new Response(response.body, { status: response.status, headers });
}
