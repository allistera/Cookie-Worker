const ENTITIES = /** @type {Record<string, string>} */ ({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

/** @param {number} code */
function fromCodePoint(code) {
  // Out-of-range references are left as nothing rather than thrown on.
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/**
 * Strips HTML markup and decodes numeric and common named entities in a single
 * pass so `&amp;lt;` stays `&lt;`. Collapses whitespace linearly to avoid
 * quadratic rescans on long runs of U+00A0 or bare CRs.
 *
 * @param {string | null | undefined} html
 * @param {{scriptReplacement?: string, blockBreak?: string}} [options]
 */
export function htmlToText(html, { scriptReplacement = '', blockBreak = '\n\n' } = {}) {
  return (
    (html ?? '')
      .replace(/\0/gu, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, scriptReplacement)
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, scriptReplacement)
      .replace(/<br\s*\/?>/giu, '\n')
      .replace(/<\/(p|div|section|article|li|tr|h[1-6])>/giu, blockBreak)
      .replace(/<[^>]+>/gu, '')
      .replace(/&#(\d{1,7});/gu, (_, digits) => fromCodePoint(Number(digits)))
      .replace(/&#x([0-9a-f]{1,6});/giu, (_, hex) => fromCodePoint(Number.parseInt(hex, 16)))
      // Named entities last, &amp; among them, so "&amp;lt;" stays the text "&lt;".
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/giu, (_, name) => ENTITIES[name.toLowerCase()])
      .replace(/[ \t\f\v]+/gu, ' ')
      .replace(/\s+/gu, (run) => (run.includes('\n') ? '\n' : run))
      .replace(/\n{3,}/gu, '\n\n')
      .trim()
  );
}
