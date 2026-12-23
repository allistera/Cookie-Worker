# Richer mail search — design

Approved 2026-12-23.

## Intent

Mail search and saved views should combine terms the way task filters
already can, so a saved view can do real triage ("unread from my boss OR
my accountant, NOT newsletters"). They should also understand `is:starred`,
`is:unread`, `larger:` and `filename:`.

## Goals

- Combining terms: `OR` (also `|`), `NOT` (also `-term` and `!term`), and
  parentheses. Terms next to each other mean AND. NOT binds tightest, then
  AND, then OR, as in task filters. Only uppercase `OR`/`NOT` are operators;
  lowercase "or"/"not" are search words.
- `is:starred`, `is:unread`, `is:read`.
- `larger:N` / `smaller:N`: plain bytes, or K/M/G (1024-based). Size is the
  whole message (`messages.raw_size`; when that's NULL, the sum of
  attachment `size_bytes`).
- `filename:pdf` matches an attachment's extension; `filename:invoice`
  matches a word in an attachment's name; `filename:"Q3 report.pdf"`
  matches the full filename (case-insensitive).
- Saved views accept all of the above. Folders stay in the folder selector
  (`in:` is still refused there).
- A malformed query (unclosed bracket, dangling OR/NOT, empty group, bad
  size) gets a short error under the search box instead of being run as
  free text.

## Non-goals

- No new UI for building queries. The input stays text.
- No change to document or task search operators. Federated (scope=all)
  search gets the new mail-only operators only by dropping the documents
  leg, as it already does for from:/has: and the rest.

## Anti-goals

- A saved view must never look like it filters when it doesn't. Every
  operator a saved view accepts has to execute as a filter.
- No slower type-ahead. A query without OR across free text stays a single
  index request.

## Constraints

- Meilisearch filters support AND/OR/NOT and grouping natively. Free text
  supports `-word` / `-"phrase"` negation but not OR.
- The index has `is_unread` and `is_starred`. Size and filenames need new
  indexed attributes (`size_bytes`, `attachment_terms`) and a full
  `scripts/reindex-meili.js messages` run after the settings change.
- Cookie-Web keeps a hand-synced copy of the parser for the dev and e2e
  search fixture. Cookie-Docs documents the operators.
- Verified pagination (saved views) has to keep working.

## Approaches

1. **One parser into a boolean tree, compiled to the index (picked).**
   Operator-only subtrees become one Meilisearch filter expression. Negated
   words become `-word` in `q`. An OR whose branches carry free text is
   rewritten as a union of branches, each one index query (text plus
   filter), and run through multi-search federation with offset paging.
   Single-request whenever possible, and it reuses federation the search
   Worker already has.
2. **Filters only: OR/NOT over operators, free words always ANDed.**
   Simplest, but "invoice OR receipt" wouldn't work, and that's the most
   natural use of OR.
3. **Fetch wide, filter in Postgres.** Exact for any expression, but slow,
   and it breaks the relevance ordering and paging the index gives.

## Decided

- Word operators, with the task-filter symbols also accepted.
- Gmail-like semantics for `larger:` (whole message) and `filename:`.
- `smaller:` and `is:read` added as pairs.

## Left to the builder

- The expansion limit for OR-over-text unions (e.g. at most 8 branches,
  with an error beyond that), and the exact error wording.
- How `attachment_terms` tokenises names (split on non-alphanumerics,
  lowercase, plus the extension and the full lowercased name).
- Whether the Meilisearch settings change and the reindex run through the
  existing search-reindex workflow or a migration-adjacent step.
