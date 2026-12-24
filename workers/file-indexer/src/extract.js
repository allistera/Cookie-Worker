import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
import { PDFiumLibrary } from '@hyzyla/pdfium';
import Tesseract from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import { fromBuffer } from 'yauzl';
import WordExtractor from 'word-extractor';

// PDFium and Tesseract run inside the scheduled Worker. There is no model
// download, document conversion API, or URL taken from a document.
const MAX_PAGES_PER_TICK = 40;
const MAX_OCR_PER_TICK = 2;
const MAX_CHARS = 100_000;
const MAX_WORD_CHARS = 1_000_000;

/** @typedef {{pdf: WebAssembly.Module, ocr:WebAssembly.Module, english:ArrayBuffer}} Engines */
/** @param {WebAssembly.Module} binary */
function instantiate(binary) {
  return (imports, ready) => {
    const instance = new WebAssembly.Instance(binary, imports);
    ready(instance, binary);
    return instance.exports;
  };
}

/** @type {WeakMap<ArrayBuffer, Buffer>} */
const trainedDataCache = new WeakMap();

/** @param {Engines} engines */
function getTrainedData(engines) {
  let data = trainedDataCache.get(engines.english);
  if (!data) {
    data = gunzipSync(new Uint8Array(engines.english));
    trainedDataCache.set(engines.english, data);
  }
  return data;
}

/** @param {Engines} engines */
async function recognizer(engines) {
  const core = await Tesseract({
    instantiateWasm: instantiate(engines.ocr),
    print: () => {},
    printErr: () => {},
  });
  core.FS.writeFile('/eng.traineddata', getTrainedData(engines));
  const api = new core.TessBaseAPI();
  if (api.Init('/', 'eng', 1) !== 0) throw new Error('OCR initialization failed');
  return {
    read({ data, width, height }) {
      const ptr = core._malloc(data.length);
      try {
        core.HEAPU8.set(data, ptr);
        api.SetImage(ptr, width, height, 1, width);
        return api.GetUTF8Text();
      } finally {
        core._free(ptr);
      }
    },
    close() {
      api.End();
      core.destroy(api);
    },
  };
}

/** @param {string} text */
function clean(text, limit = MAX_CHARS) {
  return text.replaceAll('\0', '').replace(/\s+/gu, ' ').trim().slice(0, limit).toWellFormed();
}

/** @param {Uint8Array} bytes @param {number} start @param {Engines} engines */
async function pdfPages(bytes, start, engines, retry) {
  // A prior attempt may have exhausted the isolate's CPU or memory.
  // Checkpoint every page on retry and shrink the raster before OCR.
  const pageLimit = retry ? 1 : MAX_PAGES_PER_TICK;
  const maxSide = retry ? 1350 : 1800;
  const library = await PDFiumLibrary.init({ instantiateWasm: instantiate(engines.pdf) });
  let doc, ocr;
  const pages = [];
  let chars = 0,
    scanned = 0;
  try {
    doc = await library.loadDocument(bytes);
    const total = doc.getPageCount();
    let i = start;
    for (
      ;
      i < total && i < start + pageLimit && scanned < MAX_OCR_PER_TICK && chars < MAX_CHARS;
      i++
    ) {
      const page = doc.getPage(i);
      try {
        let text = clean(page.getText());
        // A scanned page can still have a printed page number in its text layer.
        const scan = text.length < 50 && Array.from(page.objects()).some((o) => o.type === 'image');
        if (scan || !text) {
          const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
          const scale = Math.min(3, maxSide / Math.max(w, h));
          if (w * scale >= 1 && h * scale >= 1) {
            ocr ??= await recognizer(engines);
            const bitmap = await page.render({ colorSpace: 'Gray', scale });
            const read = clean(ocr.read(bitmap));
            if (read && !text.includes(read))
              text = read.includes(text) ? read : clean(text + ' ' + read);
            scanned++;
          }
        }
        if (text) pages.push({ page: i + 1, text });
        chars += text.length;
      } finally {
        page.close();
      }
    }
    return { pages, next: i < total ? i : null, scanned };
  } finally {
    ocr?.close();
    doc?.destroy();
    library.destroy();
  }
}

// The upload limit applies to compressed bytes. Preflight the archive
// before the Word parser inflates XML or builds an entry table.
/** @param {Buffer} bytes @returns {Promise<void>} */
function checkWordArchive(bytes) {
  return new Promise((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: false }, (error, archive) => {
      if (error) return reject(error);
      // Bound the sum of all entries, including relationships and media.
      const names = new Set();
      let xmlBytes = 0;
      let totalBytes = 0;
      archive.on('error', reject);
      archive.on('entry', (entry) => {
        totalBytes += entry.uncompressedSize;
        if (/\.(xml|rels)$/i.test(entry.fileName)) xmlBytes += entry.uncompressedSize;
        if (
          archive.entryCount > 4096 ||
          totalBytes > 48 * 1024 * 1024 ||
          xmlBytes > 16 * 1024 * 1024 ||
          (entry.compressionMethod === 0 && entry.compressedSize !== entry.uncompressedSize) ||
          entry.isEncrypted() ||
          names.has(entry.fileName)
        ) {
          archive.close();
          reject(new Error('Unsupported Word archive'));
          return;
        }
        names.add(entry.fileName);
        // Count actual output one stream at a time. The size-checking
        // stream in yauzl 2 can stall on mismatch under nodejs_compat,
        // so do the check before handing the archive to word-extractor.
        if (entry.compressionMethod === 0) {
          archive.readEntry();
          return;
        }
        archive.openReadStream(entry, (err, stream) => {
          if (err) {
            archive.close();
            reject(err);
            return;
          }
          stream.once('error', (error) => {
            archive.close();
            reject(error);
          });
          let actual = 0;
          stream.on('data', (chunk) => {
            actual += chunk.length;
            if (actual > entry.uncompressedSize) {
              stream.destroy();
              archive.close();
              reject(new Error('Word entry size mismatch'));
            }
          });
          stream.once('end', () => {
            if (actual !== entry.uncompressedSize) {
              archive.close();
              reject(new Error('Word entry size mismatch'));
            } else archive.readEntry();
          });
        });
      });
      archive.on('end', () => {
        archive.close();
        if (names.has('word/document.xml')) resolve();
        else reject(new Error('Missing Word document'));
      });
      archive.readEntry();
    });
  });
}

/** @param {Uint8Array} bytes @param {number} start @param {Engines} engines */
export async function extract(bytes, start, engines, retry = false) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = buffer.length >= 4 ? buffer.readUInt32BE() : null;
  if (signature === 0x504b0304) {
    await checkWordArchive(buffer);
  } else if (signature !== 0xd0cf11e0 || buffer.length < 512) {
    // Let PDFium resolve cross-reference offsets in the original byte stream.
    if (buffer.subarray(0, 1024).includes('%PDF-')) return pdfPages(buffer, start, engines, retry);
    throw new Error('Unsupported file signature');
  }
  const doc = await new WordExtractor().extract(buffer);
  const text = clean(
    [
      doc.getBody(),
      doc.getHeaders(),
      doc.getFootnotes(),
      doc.getEndnotes(),
      doc.getTextboxes(),
    ].join(' '),
    MAX_WORD_CHARS,
  );
  return { pages: text ? [{ page: null, text }] : [], next: null, scanned: 0 };
}
