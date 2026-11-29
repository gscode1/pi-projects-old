// Compile-time constants set by esbuild (`--define`) and by vitest's `define` (04 §8.6, D53).
declare const __PP_TEST__: boolean;
declare const __PP_PKG_VERSION__: string;

declare module "*.sql?raw" {
  const text: string;
  export default text;
}

declare module "*.md?raw" {
  const text: string;
  export default text;
}
