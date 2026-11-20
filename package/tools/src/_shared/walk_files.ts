import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { WalkedFile } from "./walk_files.contract.js";


const IGNORED_WALK_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".vite", ".turbo", ".codebase-memory",
]);

export type { WalkedFile } from "./walk_files.contract.js";

/** Enumerate ordinary files, respecting the established ignored-directory policy. */
export async function walkFiles(root: string): Promise<WalkedFile[]> {
  const output: WalkedFile[] = [];
  await walk(root, root, output);
  return output;
}

async function walk(root: string, current: string, output: WalkedFile[]): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_WALK_DIRS.has(entry.name)) await walk(root, full, output);
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await stat(full).catch(() => null);
    if (!info) continue;
    output.push({
      path: full,
      relativePath: relative(root, full).replace(/\\/g, "/"),
      mtimeMs: info.mtimeMs,
    });
  }
}
