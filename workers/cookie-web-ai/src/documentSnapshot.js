// Shared checks for the document draft Cookie-Web sends to Follow-through
// and document chat. A draft may include every tab so later notes are read,
// not only the open tab.

export const MAX_BLOCKS = 500;
export const MAX_TABS = 50;
const MAX_TAB_TITLE = 200;

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} blocks */
export function validBlocks(blocks) {
  return (
    Array.isArray(blocks) &&
    blocks.length <= MAX_BLOCKS &&
    blocks.every(
      (block) => isObject(block) && typeof block.type === 'string' && isObject(block.data),
    )
  );
}

/** @param {unknown} tabs */
export function validTabs(tabs) {
  if (tabs === undefined || tabs === null) return true;
  if (!Array.isArray(tabs) || tabs.length === 0 || tabs.length > MAX_TABS) return false;
  return tabs.every(
    (tab) =>
      isObject(tab) &&
      typeof tab.title === 'string' &&
      tab.title.length <= MAX_TAB_TITLE &&
      validBlocks(tab.blocks),
  );
}

/** Tabs to read when the draft names more than one; otherwise the open blocks.
 * @param {any} document
 * @returns {any[] | null}
 */
export function readableTabs(document) {
  return Array.isArray(document?.tabs) && document.tabs.length > 1 ? document.tabs : null;
}
