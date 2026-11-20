# Wave 6 — CLI and React SDK scope (worker 2)

## Outcome and ownership

Audited only `plugins/chat-workspace/**` and `package/chat-ui-react/**` against the immutable Wave 4 direct gate (323 original diagnostics) and broad strict gate (1,193). **Zero additional direct source-role edges safely removed by this worker.** No production source refactor was retained; no checker, baseline or tests were modified.

## Exact audit checkpoint

The shared working tree currently has **257 direct** source-role findings (38 within this plugin, 20 within the React SDK), **26** C++ naming/pair diagnostics, **233** parser/resolution blockers and **1** literal cycle. The broad strict audit has **1,078** total findings. Compared using counted exact semantic `[rule,file,full data]` signatures (excluding line/column location), the current tree has **one new narrow** and **two new strict** findings, all **outside this worker's assignment**: `plugins/open-file/src/panel/runtime.public.tsx` (both profiles) and `plugins/open-file/src/server.ts` (strict). The prime has been notified. Do not claim global zero-new acceptance until that owner resolves them.

## Attempted safe changes and blockers

- Evaluated the browser preview bridge's type-only import of `desktop_protocol/src/protocol.public.ts`. Switching to the package's published `@hh/desktop-protocol/types` boundary would remove one direct and one strict source-role finding, but the package was not installed in the plugin's local `node_modules`. Bun installation on Windows failed with `EPERM` for 12 local `file:` packages. The bridge import, trial package dependency and trial Bun lock entries were reverted. Restored the existing local SDK install directories from their source workspaces; plugin and SDK TypeScript checks again pass. No credit taken.
- `scripts/dev.ts → scripts/build.ts` is a candidate for genuine build/preview source consolidation. A guarded edit of `scripts/build.ts` and `package.json` failed with Windows `user-mapped section open`. Both remained unchanged by this attempt. The running owner was left untouched.
- `cli/tui/src/terminal/buffers.ts → buffers.public.ts` similarly allows an actual terminal-buffer leaf ownership migration while retaining the public API and source-pinned compatibility path. Guarded migration failed before the first write because `buffers.ts` was memory-mapped. Original code was confirmed intact; no role suffixes, aliases or duplicated implementation were added.
- Other audited diagnostics include pinned runtime Session-worker/lease/watchdog paths, TUI Public-to-Public React/Solid composition, index compatibility exports, browser React peer resolution and independent SDK tool-renderer bindings. These require coordinated actual owner moves with preserved source-pinned tests; import retargeting would create new strict diagnostics or silently move the same dependency.

## Validation

- `npm --prefix plugins/chat-workspace run typecheck`: **PASS** after restoring local SDK installation.
- `npm --prefix package/chat-ui-react run typecheck`: **PASS**, including SDK source policy.
- `bun test src/terminal/buffers.test.ts` in TUI: **2 PASS / 0 FAIL**.
- `bun test test/vendor-idle-watchdog.test.ts test/network-access-lease.test.ts` in CLI runtime: **9 PASS / 0 FAIL**.
- `git diff --check` on reviewed plugin files: **PASS**.

The component code and test behavior remain unchanged. The only files written outside transient audit output during this worker's tool attempt were the restored trial dependency metadata and the ignored `node_modules` local package copies. The plugin's already-dirty `bun.lock` was touched by Bun install, then the three trial dependency records were removed without resetting pre-existing user changes.
