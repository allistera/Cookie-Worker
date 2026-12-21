#!/usr/bin/env node
// Writes contracts/api.schema.json, the JSON Schema bundle of the API
// contracts in shared/contracts. Run after changing a schema; a test
// (shared/contracts/index.test.js) fails while the committed file is stale.
import { writeFile } from 'node:fs/promises';
import { renderJsonSchemaBundle } from '../shared/contracts/index.js';

const target = new URL('../contracts/api.schema.json', import.meta.url);
await writeFile(target, renderJsonSchemaBundle());
console.log(`Wrote ${target.pathname}`);
