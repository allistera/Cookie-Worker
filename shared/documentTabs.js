/**
 * The tab a document's own `blocks` mirror: its first root tab, as Cookie-Web
 * decides it (primaryTabBlocks in documentTabs.js). Undefined for a document
 * without tabs, whose blocks are its whole body.
 *
 * @template {{parentId?: string | null}} T
 * @param {T[] | null | undefined} tabs
 * @returns {T | undefined}
 */
export function primaryTab(tabs) {
  if (!Array.isArray(tabs)) return undefined;
  return tabs.find((tab) => (tab.parentId ?? null) === null) ?? tabs[0];
}
