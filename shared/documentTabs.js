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

/**
 * A document's tabs, or one holding its blocks when it has none. The id and
 * title are the ones Cookie-Web shows for a document without tabs
 * (resolveDocumentTabs in documentTabs.js).
 *
 * @param {any[]} blocks
 * @param {any[] | null | undefined} [tabs]
 * @returns {any[]}
 */
export function tabsOrDefault(blocks, tabs) {
  if (Array.isArray(tabs) && tabs.length > 0) return tabs;
  return [{ id: 'main', parentId: null, title: 'Tab 1', blocks }];
}

/**
 * Every block in a document: across its tabs when it has them, otherwise the
 * legacy `blocks` array. `blocks` itself is only the first tab.
 *
 * @param {any[] | null | undefined} blocks
 * @param {any[] | null | undefined} [tabs]
 * @returns {any[]}
 */
export function allTabBlocks(blocks, tabs) {
  if (Array.isArray(tabs) && tabs.length > 0) {
    return tabs.flatMap((tab) => (Array.isArray(tab?.blocks) ? tab.blocks : []));
  }
  return Array.isArray(blocks) ? blocks : [];
}
