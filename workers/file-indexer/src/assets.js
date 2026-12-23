import pdf from '@hyzyla/pdfium/pdfium.wasm';
import ocr from 'tesseract.js-core/tesseract-core-simd-lstm.wasm';
import english from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz';

export const engines = { pdf, ocr, english };
