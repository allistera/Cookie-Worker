// Ported verbatim from Cookie-Web's api/_lib/documentText.js — pure JS, no
// Node APIs.
//
// Flattens a document's title + Editor.js blocks into plain text for
// search: the generated tsvector column and the Meilisearch document both read
// from content_text, computed by flattenBlocksToText and written alongside
// every title/blocks save.

import { flattenWorkbookCellText } from './univerTableData.js';

import { plainText } from './plainText.js';

/** @param {string[]} lines @param {string} text */
function pushIf(lines, text) {
  if (text) lines.push(text);
}

// @editorjs/list nests items arbitrarily deep via item.items; each item's own
// text lives in item.content.
const MAX_LIST_DEPTH = 16;

/** @param {any[]} items @param {string[]} lines @param {number} [depth] */
function listItemLines(items, lines, depth = 0) {
  if (depth > MAX_LIST_DEPTH) return;
  for (const item of items ?? []) {
    pushIf(lines, plainText(item?.content));
    if (Array.isArray(item?.items) && item.items.length > 0) {
      listItemLines(item.items, lines, depth + 1);
    }
  }
}

/**
 * @param {any[] | null | undefined} blocks
 * @param {string[]} lines
 */
function appendBlockLines(blocks, lines) {
  for (const block of Array.isArray(blocks) ? blocks : []) {
    switch (block?.type) {
      case 'header':
      case 'paragraph':
        pushIf(lines, plainText(block.data?.text));
        break;
      case 'list':
        listItemLines(block.data?.items, lines);
        break;
      // Current table blocks store a full Univer workbook snapshot; older
      // ones (not yet migrated) still carry the pre-Univer content grid.
      // Both are read here so search stays correct regardless of migration
      // status.
      case 'table':
        if (block.data?.workbook) {
          for (const text of flattenWorkbookCellText(block.data.workbook)) pushIf(lines, text);
        } else {
          for (const row of block.data?.content ?? []) {
            for (const cell of row ?? []) pushIf(lines, plainText(cell));
          }
        }
        break;
      case 'code':
        pushIf(lines, String(block.data?.code ?? '').trim());
        break;
      case 'image':
        pushIf(lines, plainText(block.data?.caption));
        break;
      case 'kanban':
        // Kanban fields are plain text (no inline toolbar), unlike
        // header/paragraph/list/table's HTML.
        for (const lane of block.data?.lanes ?? []) {
          pushIf(lines, lane?.title);
          for (const task of lane?.tasks ?? []) {
            pushIf(lines, task?.title);
            pushIf(lines, task?.description);
          }
        }
        break;
      default:
        break;
    }
  }
}

// The title of an only tab is left out: every document has that tab, and
// "Tab 1" would be a word in all of them.
//
// Blocks with no representable text (delimiter, date, excalidraw, and any
// unrecognized future block type) are silently skipped rather than throwing,
// so an unfamiliar block never breaks a save.
/**
 * @param {any} title
 * @param {any[] | null | undefined} blocks
 * @param {any[] | null | undefined} [tabs]
 */
export function flattenBlocksToText(title, blocks, tabs = []) {
  const lines = [plainText(title)];
  if (Array.isArray(tabs) && tabs.length > 0) {
    for (const tab of tabs) {
      if (tabs.length > 1) pushIf(lines, plainText(tab?.title));
      appendBlockLines(tab?.blocks, lines);
    }
  } else {
    appendBlockLines(blocks, lines);
  }
  return lines.filter(Boolean).join('\n').trim();
}
