# Open File

Read-only repository file explorer for Homegrowh Harness. Catalog registration is in
`configs/extension.toml` (shipped extension, like GitHub), **not** a second dynamic
`plugins/open-file/extension.toml`.

## UI

- Presentation follows this repository's `plugins/github` (not github.com): #101010
  background, Segoe UI, 55px toolbar with 33px pills, 37px file/filter headers,
  26px tree rows, 250px explorer and transparent 12px splitter with 1px rule.
- Uses the SAME shared VS Code file/folder icon resolver as GitHub. No text/emoji
  substitute icons. Filter matches materialized files only, preserving lazy directories.
- File content left, directory tree right; draggable/keyboard splitter.
- No branch, Git command, status badge, or diff. Click a file to read its actual contents.
- Markdown: React Markdown/unified, GFM tables, tasks, autolinks, strikethrough and
  footnotes; math via KaTeX, syntax-highlighted fenced code, heading anchors,
  sanitized HTML/details, relative file links, preview/source toggle and copy.
- Repo header displays the full root path as static right-chevron breadcrumbs;
  file header also uses path breadcrumbs. Separators are not interactive.
- File header's right-aligned three-dot menu owns Refresh, Copy contents and
  Copy absolute path (with Escape/outside-click dismissal and keyboard navigation).
- Other UTF-8 / BOM UTF-16 text files and Markdown Source: `@pierre/diffs` **1.2.12**
  `File`, the same installed version/theme/options as `plugins/github`. No fabricated
  patch or comparison. Markdown Preview remains React Markdown/KaTeX, with Highlight.js
  for fenced code blocks. Pierre is lazy and its Shadow DOM CSS is checked at build time. Binary or >2 MiB files show an explanation instead.
- All code, CSS and KaTeX fonts are local build assets. Repository HTML is sanitized
  before trusted math/highlight transforms. Raw scripts/iframes/event handlers are
  removed. Images are intentionally placeholders (no remote tracking or file leak).
- Vietnamese/English dictionaries belong to the plugin. Host locale API only changes
  presentation labels, never file content or paths.

## Ownership and lifecycle

- Catalog: `logic = process`, `process_order = serial`, `view = right.panel`,
  `switch_lifecycle = dispose`. Manifest module scope is `host`, as required by
  the current loader; **view disposal**, not scope, controls tab switching.
- Boot contribution: `extensionId = open-file`, `switchLifecycle = dispose`.
  Skeleton first; UI runtime after two animation frames. Markdown/highlighting JS
  is a separate chunk imported only when a file is selected.
- Exactly one `registerBuffer("open-file", receive)` per mounted panel, same public
  Host buffer as GitHub. The renderer requests `set_repository` from its own backend.
- Backend instance owns the root, serial operation queue, epoch, bounded change
  journal, directory watchers, selected-file parent watcher, and tokenized loopback
  HTTP endpoint. Host never transports file contents. No disk state or writes.
- Directory reads and watches are lazy. No recursive scan/watch. Collapsing a subtree
  releases descendants; selected-file parent remains watched even if collapsed.
  Tree DOM is virtualized (26px rows), not thousands of hidden DOM nodes.
- Watchers append affected direct parents to a bounded journal. One non-overlapping
  1s poll per mounted panel reads revisions; only expanded affected directories and
  the selected file refresh. No periodic full scan or Git subprocess. Polling stops
  on transport/watch failure; refresh/repository selection is explicit.
- Repository switch closes previous watches and increments epoch. Queue ordering,
  renderer generation fences and file-selection cleanup reject stale replies.
- Disposer unmounts React, unregisters buffer, stops timers/ResizeObserver, aborts
  fetches, cancels animation frames and removes shell/scripts/styles/locale observer.
  Host `close` releases the endpoint and all backend watches/reads, including when
  initialization is pending; idempotent close and uninstall are supported.
- Errors preserve canonical six-field HHError (native metadata/causes included),
  shown in a dismissible in-panel banner. Symlinks/junctions, absolute/traversal
  paths and stale repository generations are rejected.

## Build and test

```sh
npm --prefix plugins/open-file ci
npm --prefix plugins/open-file run build
npm --prefix plugins/open-file run typecheck
npm --prefix plugins/open-file test
npm --prefix plugins/open-file run test:panel
```

`dist/plugin.cjs`, `dist/embedded.js`, `dist/embedded.css`, UI chunks/CSS and local
fonts are build outputs. Tests cover repository lazy/watch/security/binary limits,
transport/CORS/lifecycle/epochs, Markdown/XSS, and production React effects in a DOM
emulator. The emulator is not a claim of a real Electron integration test.
`tests/source.electron.cjs` is an additional real-Chromium smoke for Pierre source,
Shadow DOM CSS and breadcrumb separators. It requires a working Electron runtime;
it is not included in the Bun suite. The current sandbox run exited before producing
its completion report, so this real-Electron check is **not confirmed**.

Host installation/approval is still required through the Extensions catalog;
editing the TOML or building alone does not mark this extension installed.
