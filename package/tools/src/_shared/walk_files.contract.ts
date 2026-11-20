/** Declaration-only contract extracted from walk_files.ts. Runtime APIs remain in their original owner. */

export interface WalkedFile {
  path: string;
  relativePath: string;
  mtimeMs: number;
}
