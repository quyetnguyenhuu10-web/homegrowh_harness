# Vendor conversations: public service boundary

Chat Workspace owns every conversation, metadata record, renderer and viewport.
`chat_vendor.extension_id` is an association, not transfer of ownership. Conversation
Store and Session Runtime V2 remain the only persistence and request runtimes.

## Extension contract (desktop protocol 1.2)

A right-panel model extension requests `chat_workspace.conversations` in its
Host-validated `requested_apis`. Host supplies `context.conversations` to the
registered embedded contribution. No extension ID, DOM node, view ID or Host grant
is accepted in the extension API payload.

```ts
const api = context.conversations;
const { conversationId } = await api.create({ repositoryPath });
await api.open({ conversationId, target: "extension_panel" });
await api.close({ conversationId }); // presentation only, never Cancel/delete
```

`list({ repositoryPath })` returns associated conversations from the existing
catalog. `initialConversationId`, when supplied by Host navigation, names the
conversation to open on first mount instead of selecting/creating another one.

The three-dot button, menu, account popup and account renderer are implemented
entirely by the extension in its own panel. Host and Chat Workspace have no
account-menu API, header-action registry, account labels or account callbacks.
The extension's 26px button uses a 16px SVG, not a font-sized ellipsis. Its account
popup is a local overlay, never a Host top-layer modal.

## Conversation navigation buffer

`subscribeConversations(listener)` registers a mount-scoped buffer handler. Host
replays the latest accepted Workspace catalog, filtered by the mount's granted
vendor identity, then pushes full snapshots on catalog changes. This includes
creation, rename and deletion (an empty array clears navigation). Before the first
catalog arrives there is no replay; no backend query or polling is started by
registration. Each delivery is detached from Host state and other subscribers.

Codex and Antigravity register when mounting navigation, render updates even while
the navigation tab is retained/hidden, and unsubscribe on disposal. Opening the
navigation tab renders the buffered list without a new conversation query; the
repository picker still explicitly reads `repositories()`. Search and repository
grouping remain extension-owned presentation. Replaced/disposed mount capabilities
cannot subscribe or receive further updates. Workspace remains domain truth; this
buffer does not add persistence, permissions, or Session lifecycle operations.

## Tab title buffer

Workspace publishes accepted catalog snapshots to the Host-owned buffer, using
the same push/replay/dispose pattern as the active-repository buffer. The
extension registers `subscribeTitles(listener)` through its mount-scoped API.
The listener receives `{ conversationId, title }` for that mount's selected
conversation, including a replay on late registration. Opening a new chat through
Workspace also changes this selection; extensions must not keep following only
the conversation selected by their own navigation UI.

Codex and Antigravity use `createVendorConversationTabTitle` to consume this
buffer. Its `getTitle` call reads the matching buffered Workspace title and
updates Host chrome; catalog rename notifications do not issue backend title
queries. An explicit title read without a matching snapshot still uses the
authorized Workspace operation. No polling or Host background reconciliation is
installed. Unsubscribe/dispose releases listeners; selection/revision guards
prevent delayed reads from overwriting a newer title or a different chat.

## Native chat UI contributions

`conversations.ui.mount({ id, placement: "chat.overlay", component: "mode-pill",
props, onAction })` creates a mount-scoped UI lease. `props` supplies `label`,
`value`, `expanded`, `x`, `y`, `brandIcon` (bounded SVG data URL), and `items` of
`{ id, label, icon }`. Item IDs and labels are extension-owned, not Host vendor
branches. The returned handle offers `update(props)` and idempotent `dispose()`.

Chat Workspace renders the component inside the isolated native chat renderer,
above its transcript, so Electron's WebContentsView cannot occlude the controls.
Only the pill intercepts pointer events; the rest of the viewport stays interactive.
Pointer capture, drag threshold, tooltips, tab ARIA and keyboard navigation are
renderer-local. Actions (`toggle`, `select`, `move`) go back to the registered
extension callback, which remains the sole selection/expansion/position owner.
Codex and Antigravity use this API via their existing tab island. Their Host DOM
controls remain usable when account/navigation presentation hides the native view.
No DOM polling, snapshot attribute observer or vendor-specific mirror is needed.

Host binds extension identity to the authorized contribution mount, buffers full
UI snapshots before surface creation, and replays them on native ready/remount.
An authorized vendor-associated sidebar receives the same extension contributions;
selecting a mode activates the original extension before dispatch, never another
account controller or Session. Main verifies the exact child renderer, surface
visibility, contribution ID, instance ID and action payload. Disposed/replaced
leases cannot consume late actions. Updates cannot remount the chat renderer.

Only declarative `mode-pill` at `chat.overlay` is currently supported, not arbitrary
HTML, executable modules, callbacks or React elements crossing IPC. Limits: eight
contributions per mount, sixteen unique items per pill, bounded coordinates and
icons. SVG is rebuilt through the existing geometry allowlist (no scripts or
external resources). No sandbox/network/persistence permission changes are made.
This is an additive extension capability; Host and native preload/renderer must
be rebuilt together because the private pill-specific IPC is replaced by generic
`desktop:chat-surface-ui-state` / `desktop:chat-surface-ui-action` messages.

## Authorization and lifecycle

- The currently authorized view entry receives a closure bound to its catalog ID.
- Host main verifies installed state and the requested API before forwarding a
  create/list/authorize operation. It injects its private authorization grant;
  renderer/extension code never receives that grant.
- Chat Workspace checks the grant and association before authorizing extension
  control. Extension A cannot open or close a B-associated or ordinary conversation.
- The Host grants a private child outlet within the already-mounted extension tab.
  The workspace delegate renders a React portal/viewport into that exact outlet.
  Vendor open/close never calls HostPagePort or opens another tab. HostPagePort
  remains solely for the existing ordinary sidebar feature.
- Existing primary/sidebar placement checks also account for inline surfaces.
  One vendor surface replaces its current conversation without allocating a tab.
- Close disposes the viewport only. Session state and history are untouched.
- An unavailable vendor never causes identity migration or another database.
  Requests that cannot acquire a live inline extension outlet return HHError.
- Host-authorized panel context reads may refer to a secondary vendor conversation;
  ordinary renderer requests still require the selected primary conversation.

## Metadata and models

`repo.json` optionally includes `chat_vendor: { extension_id }`. Old records are
unchanged. Creation writes the association with initial metadata; rename preserves
it. No SQLite table or per-conversation icon asset is added.

Catalog projections carry the association. Icons are resolved from the current
Host extension catalog and fall back when the extension is absent. Vendor model
entries carry their registered extension ID, independent of transport provider.
UI filters by that ID; backend validates both Send admission and persisted model
selection against the same registry ownership. Cross-vendor/static models are
rejected before admitting a vendor Send.

Unavailable saved model IDs and reasoning are returned unchanged and never
rewritten on open. The composer displays unavailable state and requires an explicit
valid selection; no hidden fallback is saved. New conversations without available
models remain readable with Send disabled.

All failed create/open/close operations preserve six-field HHError values and
causes. Uninstall never invokes conversation deletion. Repository permissions are
not changed by vendor association or panel navigation.

## Verification

Owner coverage: `host/desktop/test/vendor-conversations.test.ts`, metadata/catalog
tests, `package/chat-workspace/tests/vendor-model-scope.test.ts`, existing sidebar
viewport tests, and extension account-popup tests. Real Electron interactions and
provider requests require a running/rebuilt Host and are separate from unit tests.


### Nested native UI geometry ownership

The private ChatUI state envelope binds the granted `surfaceId` separately from
its source `slotId`. `NativeChatPanel` renders into a nested geometry slot, whose
ID is not the extension UI owner. Main routes presentation by the stable surface
identity and routes vendor actions back to the original source outlet. This
prevents a valid UI snapshot from disappearing when the real React panel creates
its inner native viewport. The public mount/update/dispose API is unchanged.

`host/desktop/test/chat-ui-sidebar-production.browser.cjs` mounts the actual
`NativeChatPanel`, drives real Electron pointer input through chat/accounts/
navigation/chat, checks the renderer PID stays unchanged, and captures both guest
and OS-composited BrowserWindow screenshots. Run once normally (Codex), once with
`--antigravity`. Only backend responses are deterministic local test data; the Host
preload, extension React island and native Chat Workspace renderer are real.
