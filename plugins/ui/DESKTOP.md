# UI-owned Desktop runtime

`npm run build:desktop` builds `src/desktop/runtime.public.tsx` into the standalone
page `dist/desktop/index.html`. Electron loads this page with an isolated narrow
bridge. UI imports its own presenters and the neutral Desktop wire package; it
does not import Host, Session or database code.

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

After `npm --prefix plugins/ui run build:desktop`, run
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
