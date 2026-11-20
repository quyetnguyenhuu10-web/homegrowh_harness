# @hh/chat-workspace — embedded plugin shell and compatibility tooling

Local SDK installation/build: [Chat UI SDK integration](../../docs/CHAT_UI_SDK_INTEGRATION.md).
From the repository root: `npm run chat:install`, `npm run chat:build`,
`npm run chat:check`. npm owns installation; Bun remains a build/test tool.

Production composition and the renderer application/request buffer live in
[`package/chat-workspace`](../../package/chat-workspace/README.md). Reusable
React presenters, CSS and dictionaries now belong to the independent
[`@hh/chat-ui-react`](../../package/chat-ui-react/README.md) SDK.
The Desktop Host still launches this as a separately running embedded plugin:
`plugin.json` and `src/plugin.public.ts` expose the manifest and renderer
descriptor. Electron Host starts `dist/backend/main.mjs` using its own
Electron executable with `ELECTRON_RUN_AS_NODE=1`; the Node/esbuild
backend bundle delegates lifecycle to `package/chat-workspace/src/runtime.public.ts`.
Neither the Chat Workspace Session owner nor the SQLite worker runs in Bun.

Desktop invokes independent [`conversation-store`](../../lib/conversation-store/README.md)
and [`session-runtime-v2`](../../lib/session-runtime-v2/README.md)
through **public library APIs** and a bounded in-process request queue.
These providers have no plugin manifests, Plugin Loader or Plugin Service
runtime, and MCP state belongs to `lib/mcp-workspace`.
The separate native Session, terminal and MCP runtimes still use Message Hub
where there is an actual process boundary.

The legacy Plugin Service RPC client has been preserved solely under
`test/support/legacy_plugin_service.ts` to exercise cross-process
compatibility. Desktop production code does not import it.

`src/index.ts` and `src/protocol.ts` are compatibility re-exports.
`src/production_web`, `demo`, `cli`, `test` and `scripts`
are legacy previews, CLI/TUI or build/test adapters, **not** owners of the
Desktop presentation or data pipeline.

The renderer-only description below is historical UI design guidance. Its
components now live in `package/chat-ui-react/src/presentation`.

## Design skill and UI review

The repository contains the GitHub skill [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) at `../../.agents/skills/ui-ux-pro-max/`, with its original `SKILL.md`, searchable datasets, Python scripts, MIT license and pinned upstream commit. This UI is a developer-tool/IDE interface, so we use its guidance for dense, readable information hierarchy, consistent icons, keyboard focus, restrained interaction feedback and reduced motion. We intentionally preserve `md_ai`'s neutral charcoal palette rather than applying unrelated blue/neon palette recommendations.

To repeat the targeted review from the repository root:

```powershell
python .agents/skills/ui-ux-pro-max/scripts/search.py "IDE coding workspace dense professional dark" --domain product
python .agents/skills/ui-ux-pro-max/scripts/search.py "keyboard focus feedback" --domain ux
python .agents/skills/ui-ux-pro-max/scripts/search.py "forms inputs focus accessibility" --stack react
```

Design changes remain inside the renderer: clearer tool labels and file paths, compact result panes with working Copy controls, a tighter neutral composer, visible keyboard focus, and responsive gutters. No skill code is imported into the runtime bundle.

## Conversation appearance reference

The conversation region (transcript, user/assistant messages, thinking, tool rows, composer, model/access popovers) visually follows the dark conversation design from `D:/md_ai`:

- `src/renderer/shell/layout/threePaneLayout.css`
- `src/plugins/chat/ui/thread/ChatThread.css`
- `src/plugins/chat/ui/composer/ChatComposer.css`

The visual adaptation is isolated in `src/chat_container/theme.css`. It deliberately does **not** port md_ai's row store, thread virtualization, scroll controllers, actions, IPC, or composer state management. The HH UI retains its own buffers, paging protocol, input emission, menu selection, and tool payload semantics.

The demo also uses repository-conversation navigation, not a flat "recent conversations" list. Original source CSS lives alongside its component in `src/navigation/LeftPanel.css` and `src/navigation/LeftPanelConversationMenu.css`; `src/navigation/styles.css` contains the integration tokens. `ConversationNavigation` renders caller-supplied `items` in caller order, with no filesystem or IPC dependencies.

`createConversationNavigationState(initialConversationId?, initialRepositoryPath?)` is the **UI-owned selection controller**, shared between `ConversationNavigation` and `ChatContainer`. Pass `ChatContainer.navigation = { items, state, requestBuffer }`. Each item is either `{kind:"conversation", id, title, running?}` or `{kind:"repository", path, name, conversations:[...]}`. Navigation sends typed requests through `requestBuffer.push`: `add_repo`, `new_conversation` (with `repositoryPath` or null), `create_conversation` (when a newly observed repository has no conversations), and `select_conversation` (with ID and repository path). Empty-repo create is deduplicated across React remounts; on a rejected asynchronous create, the caller can invoke `state.clearPendingCreation(path)` to retry. The caller persists changes and supplies updated items; after creating a conversation, call `state.open(newId, repositoryPath)` to select the acknowledged ID. The UI never fabricates an ID or writes a DB. The composer blocks Send when none is selected and every Send under navigation includes `conversationId` from the **current** state at dispatch time. `ChatContainer` only composes the independent navigation and binds this ID; it does not implement repository/request policy.

Edit and Write share the presentation-only `tools/diff` viewer. **Edit is a replacement, not a comparison**: every line of `oldContent` is rendered red with `-`, followed directly by every line of `newContent` rendered green with `+`, even if lines happen to be identical. There are no computed matches, context sections, or separate hunks, and no external comparison-library dependency. The expanded header shows the filename, while hovering reveals the full path. The copy button copies all new lines prefixed with `+` followed by all old lines prefixed with `-` as requested. `ChatContainer.workspacePath` is an optional presentation-only base path for absolute-path tooltips; it never reads files.

The modules mirror `plugins/tui/src`: `chat_container` owns buffers and message UI; `menu_model` owns selection; `error_banner` owns transient notices; `chat_container/container.public.tsx` owns typed dispatch to the independent `tools/*/render_*.tsx` implementations. Each tool has its own pure presentation adapter, without filesystem/tool execution. The standalone demo offers **Demo hội thoại · đầy đủ tool**, interleaving user, thinking, tool, and assistant messages with all tool names, aliases, failures, compaction and cancel. **Demo scroll · 4.000 rows** is selected initially: 1,000 turns of differently sized user, thinking, tool, and assistant rows. Paging follows `host/cli/src/package/database-chat-caller.ts`: a 120-row latest window, up to 240 visible rows, request IDs and directional older/newer flags, cursor-based windowing, serialized page requests and incremental latest refresh. The React scroll controller preserves the visible row across prepend/trim, matching TUI scroll anchoring rather than snapping to the newly loaded page end. Fixtures represent already-projected DB rows, not raw DB events.

The Electron-only visual smoke test `scripts/visual-check.cjs` captures `dist/visual-check.png` with an isolated test profile. It does not build or launch the source md_ai app.

It exposes `ChatContainer` / `createChatContainer` / `chatContainer`, observable buffers, a dedicated composer, error banner, and `renderTool(name, payload)` with the same name/payload types and argument dispatch as TUI. Each tool owns its own JSX presentation; there is no intermediate `toolView` model or shared generic renderer. UI state is renderer-local; input and paging only emit through caller-provided `inputBuffer` and `requestBuffer`.

## Engineering boundaries

- `src/chat_container/container.public.tsx` owns tool dispatch; `src/tool_renderer.types.ts`
  holds the independent, data-only tool payload contract. No renderer imports
  the chat container to obtain its tool types.
- The Public React entrypoints are `chat_container/{container,composer}.public.tsx`,
  `menu_model/menu.public.tsx`, `error_banner/banner.public.tsx` and
  `navigation/navigation.public.tsx`. The `src/index.ts` entry still exports
  the same consumer-facing API.
- Individual tools are independently implemented as
  `tools/<domain>/render_<domain>.tsx`. They do not call one another or a
  Public orchestrator. Cross-tool presentation widgets are deliberately
  identified as `presentation.shared_leaf.tsx`,
  `file_path.shared_leaf.tsx` and `diff/diff_view.shared_leaf.tsx`.
  The diff widget is shared by Edit and Write to preserve identical replacement
  semantics, copy behavior and appearance. Each shared primitive has no imports
  from other shared primitives or Public implementations.
- UI state stays in the React tree, browser clipboard, and caller-injected
  buffers. The plugin has no IPC, filesystem, Session or process owner.
  `test/architecture-boundaries.test.ts` guards these boundaries.

## Demo

From the repository root:

```powershell
bun plugins/ui/scripts/build.ts
bun plugins/ui/scripts/dev.ts
```

Open `http://localhost:3092` for the local renderer demo. Everything is fixture data; composing a message creates a local illustrative reply, never a model or tool request. `/cancel` is likewise a UI-only simulation.

On Windows with Chrome installed, `bun plugins/ui/scripts/scroll-smoke.ts` checks the real browser viewport against the Host CLI paging behavior, including an older → older → newer traversal without losing the visible scroll anchor. It uses a temporary isolated headless Chrome profile.

To inspect the static bundle, open `plugins/ui/dist/index.html` in a browser or load this file into an Electron BrowserWindow in a **separate application** when integration is authorized. The renderer has no Node imports and no `window.electron` assumptions.

## Contract

Version 0.3 adds `LazyChatContainer`, public skeleton components and optional
`ChatContainer.transcriptLoading` / `composerLoading` presentation flags.
`modelCatalogLoading` independently controls catalog readiness, including a
loaded empty catalog (`false`). The controlled model popup paints its skeleton
on opening before materializing choices; later caller data fills the same
dialog. Direct `ModelMenu` callers have `loading`, `reasoningLoading` and
`deferContent` (default on for controlled `isOpen`). Closing cancels deferred
work. The popup never fetches data. `npm run test:model-menu` exercises these
phases in Electron with a delayed catalog and 1,200 models.
The lazy entry reports a mounted renderer through `onReady`; `onLoadError`
receives the preserved six-field HHError. Use the direct public lazy module for
a minimal bootstrap. Existing `ChatContainer` callers remain eager and the flags
default to false. `ConversationSplitLayout.navigationLoading` independently
controls its navigation placeholder. These components never fetch domain data or
insert placeholder rows into buffers. See [Desktop startup](DESKTOP.md).

The composition root accepts `renderBuffer`, `inputBuffer`, optional `requestBuffer`, `activityBuffer`, `errorBanner`, and either `menuData` or `composerItems` exactly in the spirit of the TUI. The render buffer understands `append`, `prepend`, `update`, trimming, batching, and transient error banners. The composer supports model search, dependent reasoning efforts, access and context usage. The tool viewer covers TUI tool names and aliases, including Terminal, Shell, Cancel and Compaction.

`TerminalRun` and `TerminalWrite` render their expanded output with xterm.js (a browser VT emulator), not an ANSI-to-HTML transcript. The caller sends cumulative PTY snapshots through `payload.stream = { ansiBase64, completed }` and updates the **same row ID** in `renderBuffer`; the mounted emulator appends only unseen bytes and replays the latest snapshot if Host truncates/replaces its bounded history. When the row is collapsed, its terminal view is disposed; expanding restores it from the most recent snapshot. Optional `ChatContainer.terminalRequestBuffer` emits `{type: "input", terminalId, bytes, source: "input"}` and `{type: "resize", terminalId, columns, rows}` to the caller. The UI never starts a PTY, opens IPC, reads terminal logs or owns the native process. The **Demo handle** conversation simulates live ANSI updates without starting a process.

This is **a separate UI implementation**, not a new transport or application shell. No existing repository packages are modified or imported.

Tests: `bun test plugins/ui/test`. Typecheck: `node_modules/.bin/tsc.cmd --noEmit -p plugins/ui/tsconfig.json`. Electron screenshot smoke test: `plugins/ui/scripts/visual-check.cjs` (run using an installed Electron executable).
