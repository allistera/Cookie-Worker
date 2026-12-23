declare module 'tesseract.js-core/tesseract-core-simd-lstm.js' {
  function init(options: {
    instantiateWasm: (
      imports: WebAssembly.Imports,
      ready: (instance: WebAssembly.Instance) => void,
    ) => WebAssembly.Exports;
    printErr: () => void;
    print: () => void;
  }): Promise<{
    FS: { writeFile(path: string, bytes: Uint8Array): void };
    TessBaseAPI: new () => {
      Init(path: string, language: string, mode: number): number;
      SetImage(
        ptr: number,
        width: number,
        height: number,
        components: number,
        stride: number,
      ): void;
      GetUTF8Text(): string;
      End(): void;
    };
    HEAPU8: Uint8Array;
    _malloc(size: number): number;
    _free(ptr: number): void;
    destroy(value: unknown): void;
  }>;
  export default init;
}
