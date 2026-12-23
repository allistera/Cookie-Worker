import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { extract } from '../src/extract.js';

const { resolve } = createRequire(import.meta.url);
const asset = (path) => readFileSync(resolve(path));
const engines = {
  pdf: new WebAssembly.Module(asset('@hyzyla/pdfium/pdfium.wasm')),
  ocr: new WebAssembly.Module(asset('tesseract.js-core/tesseract-core-simd-lstm.wasm')),
  english: asset('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz').buffer,
};

it('reads embedded PDF text and recognizes an image-only page in the same file', async () => {
  const result = await extract(asset('./mixed.pdf'), 0, engines);
  expect(result.pages).toEqual([
    { page: 1, text: 'The lighthouse opens on Friday.' },
    { page: 2, text: 'Orchard delivery 4729' },
  ]);
  expect(result.scanned).toBe(1);
  expect(result.next).toBeNull();
}, 15000);
it('accepts a PDF with leading bytes and checkpoints a retry after one page', async () => {
  const prefix = new TextEncoder().encode('  ');
  const bytes = new Uint8Array([...prefix, ...asset('./mixed.pdf')]);
  const result = await extract(bytes, 0, engines, true);
  expect(result.next).toBe(1);
  expect(result.pages).toEqual([{ page: 1, text: 'The lighthouse opens on Friday.' }]);
});
it('reads a short Word archive without an OLE header', async () => {
  const bytes = asset('./short.docx');
  expect(bytes.length).toBeLessThan(512);
  expect((await extract(bytes, 0, engines)).pages).toEqual([{ page: null, text: 'Fig' }]);
});
it('extracts Word text', async () => {
  expect((await extract(asset('./reservation.docx'), 0, engines)).pages).toEqual([
    { page: null, text: 'The sunset reservation is for twelve people.' },
  ]);
});
it('refuses oversized expanded Word XML before parsing', async () => {
  const bytes = asset('./reservation.docx');
  const directory = bytes.indexOf('PK\x01\x02');
  expect(directory).toBeGreaterThan(0);
  const name = bytes.indexOf('word/document.xml', directory);
  expect(name).toBeGreaterThan(46);
  bytes.writeUInt32LE(32 * 1024 * 1024, name - 46 + 24);
  await expect(extract(bytes, 0, engines)).rejects.toThrow('Unsupported Word archive');
});

it('rejects XML whose actual expansion exceeds its declared size', async () => {
  const bytes = asset('./reservation.docx');
  const directory = bytes.indexOf('PK\x01\x02');
  const name = bytes.indexOf('word/document.xml', directory);
  bytes.writeUInt32LE(1, name - 46 + 24);
  await expect(extract(bytes, 0, engines)).rejects.toThrow(/too many bytes|size mismatch/);
});

it('rejects an unsupported file even if renamed', async () => {
  await expect(extract(new Uint8Array(100), 0, engines)).rejects.toThrow('Unsupported');
});
