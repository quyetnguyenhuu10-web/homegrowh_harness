import { resolve } from "node:path"

// Source-tree tests exercise the repository's real multi-call image/config,
// not an unrelated per-user install inferred from redirected LOCALAPPDATA.
// Keep explicit caller overrides (e.g. CI's freshly built installation).
// Loaded only by Bun's [test].preload, before runtime locator constants import.
process.env.HH_EXECUTABLE_DIR ??= resolve(import.meta.dir, "../../../../../executable")
