import { readFile } from "node:fs/promises";
import { isBinaryExtension } from "./binary_file.shared_leaf.js";

/** Best-effort search read; unreadable/binary files are deliberately skipped. */
export async function readTextFileIfText(path: string): Promise<string | null> {
  if (isBinaryExtension(path)) return null;
  const buffer = await readFile(path).catch(() => null);
  if (!buffer) return null;
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  if (sample.includes(0)) return null;
  return buffer.toString("utf8");
}
