export type Entry = { name: string; path: string; kind: "directory" | "file" | "symlink" | "other" }
/** A removed child is an expected filesystem change, not a transport failure. */
export type Directory = { path: string; children: Entry[]; missing?: boolean }
export type Status = { name: string; path: string; epoch: number; revision: number }
export type FileContent = { path: string; kind: "text" | "binary" | "large" | "missing"; size: number; content?: string; lossy?: boolean }
export type Changes = { revision: number; directories: string[]; reset: boolean }
