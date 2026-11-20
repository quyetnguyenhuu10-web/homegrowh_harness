import { extname } from "node:path";

// @shared-leaf-reason: Read and search tools must agree on one binary-file classification primitive for the same input bytes.
// @shared-leaf-alternatives: Passing a per-call decision through Public would couple unrelated read/search operations; private copies could diverge on which bytes are safe to interpret as text.
const BINARY_EXTENSIONS = new Set([
  ".zip", ".tar", ".gz", ".exe", ".dll", ".so", ".class", ".jar", ".war",
  ".7z", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods",
  ".odp", ".bin", ".dat", ".obj", ".o", ".a", ".lib", ".wasm", ".pyc", ".pyo",
]);

/** Shared, policy-free file classification for read and search leaves. */
export function isBinaryExtension(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

export function isBinaryFile(path: string, bytes: Uint8Array): boolean {
  if (isBinaryExtension(path)) return true;
  if (bytes.length === 0) return false;
  let nonPrintable = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintable += 1;
  }
  return nonPrintable / bytes.length > 0.3;
}
