# UI-owned Desktop runtime

`npm run build:desktop` builds the plugin's embedded boot adapter and
`src/desktop/runtime.public.tsx` into `dist/desktop`. Electron loads the adapter
inside the Host-granted center outlet and topbar slot with an isolated narrow
bridge. The plugin owns its navigation, splitter, chat frame and navigation
toggle; the Host owns the native window, Back/Forward history and Extensions
outlet. UI imports its own presenters and the neutral Desktop wire package; it
does not import Host, Session or database code.

Startup paints the shared `DesktopSkeleton` from the initial HTML before React
or the backend is ready. The build renders it from the same public placeholders
used by React. No placeholder enters a render buffer. Desktop bounds its root
absolutely below the 32px native titlebar, so late UI CSS cannot enlarge it past
the viewport.

Navigation and `LazyChatContainer` load as separate ESM chunks. Regions reveal
as their modules and data arrive: navigation does not wait for history/model
restore; `transcriptLoading` shows a centered spinner only while the buffer is empty;
`composerLoading` keeps the real composer visible but disables all inputs and
actions until the saved selection is available. Live/history rows arriving before the open
reply display immediately and keep their DOM identity. A failed chunk ends its
own skeleton and exposes the original structured error.

After building, run `npm --prefix plugins/chat-workspace run test:startup` for an isolated
Electron regression with controlled module/data gates, late CSS and resize.
Add `-- --old-viewport` to reproduce and reject the previous 32px clipping, or
`-- --fail-chat` to check error preservation with navigation still usable. These
fixtures call no model and open no user database.

The model popup opens its mounted shell on the click itself, then waits for one
paint before materializing catalog choices. The caller can provide models later
without replacing the dialog or composer. `ChatContainer.modelCatalogLoading`
is independent of transcript/composer loading; pass `false` for a ready but empty
catalog. Direct `ModelMenu` callers can also use `reasoningLoading` for its footer.
The UI fetches no catalog itself. Run `npm --prefix plugins/chat-workspace run test:model-menu`
to check first-frame skeletons, delayed caller data, 1,200 choices, unchanged menu
geometry/DOM, reopening, loaded-empty, and closing while pending in Electron.

The existing ChatContainer, tool renderers and ConversationNavigation compose
the page. Desktop presentation state lives in `src/desktop/state.ts`:

- append the optimistic user row immediately, using the composer's UUID input ID;
- preserve that row through a latest-page response while its Send is pending;
- reject render responses for an old conversation/view;
- feed Host lifecycle events into the independent conversation activity buffer.

Conversation navigation reveals the selected conversation inside its repository
preview and the outer sidebar. It preserves caller-defined ordering and does
not reset manual scrolling when titles or activity change. The chat menu searches
both standalone and repository conversations, retaining the supplied repository
path when selecting one. Preview scrollbars appear on hover and keyboard focus.

After `npm --prefix plugins/chat-workspace run build:desktop`, run
`node host/desktop/test/navigation.browser.cjs` from the repository root for an
isolated Electron regression. It covers create/Send, stable navigation rows,
reload, menu search, hover scrollbars, manual scroll, and a catalog arriving
after selection. Its synthetic wire peer opens no user database or model.

The shared UI render buffer owns reconciliation. `push`, `append`, `prepend` and
`batch` fold matching IDs into existing rows; structurally equal rows keep their
object and emit no redundant change. `update` still reports whether its row
exists, including an equal update. Page responses settle even when there is no
changed row. Batch window changes retain equal objects with the same ID. Existing
row keys remain stable through streaming, snapshot and animation completion.

Autoscroll follows the TUI pinned-bottom rule using DOM geometry and resize
notifications: new streaming text follows only when pinned; scrolling up keeps
the visible anchor. Page responses preserve an anchor and trim the opposite edge.
There is one pending request per paging direction until layout restoration.

Desktop enables monotonic height on live token content only. Replies retain a
floor on their own live row; thinking retains it inside the expanded content
body. Collapsing thinking removes that body and its floor, and reopening starts
with its current natural height. Tool disclosures, status, images, historical
rows and page changes use ordinary auto height. The transcript-wide legacy
floor option is not enabled by this runtime. Scroll following is independent
of these floors and uses the explicit pinned-bottom state.

Retained-row streaming updates paint once per frame while the render buffer
continues to accept every mutation immediately. Mounted-row lookup and sticky
User geometry share one measured prefix index; steady scrolling/restoration
reads no row coordinates. The composer and unchanged FlowToken Markdown blocks
do not rerender for unrelated tokens. Paging and disclosure layout preserve the
scroll anchor. See [agent-loop scroll verification](SCROLL_VERIFICATION.md) for
the real Electron workload, before/after measurements and ownership details.
