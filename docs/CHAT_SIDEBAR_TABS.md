# Chat Workspace sidebar pages

## Ownership and protocol

- React navigation SDK emits `open_conversation_in_sidebar` only when its caller
  supplies `canOpenInSidebar`. It does not call a Host global or select the target
  in the primary navigation state.
- `desktopNative.pages` is a generic Host page port (`HostPagePort` in Desktop
  Protocol). Registration requires an already mounted contribution. The provider
  supplies opaque page ID/title; Host supplies tab identity/outlet and delivers
  `activate`/`close`. Host has no conversation, Send, Session, DB or tool policy in
  this port. Existing extension tabs and contributed owner pages share one strip.
- Chat Workspace enforces exclusive presentation: a conversation currently in
  main chat cannot open in the sidebar, and a conversation with an open sidebar
  tab cannot be selected in main chat (including hidden tabs and history
  navigation). A clear banner explains which surface owns it and how to release
  it. Rejected selection restores SDK navigation without resetting the current
  composer or sending a backend open. X releases sidebar presentation ownership
  immediately; Session/Send lifetime is unchanged. Switching main chat releases
  its previous presentation ownership. This is application policy, not Host or
  SDK/backend business logic; no wire/API protocol change is required.
- Chat Workspace composes one Chat Client + Presentation buffer + React presenter
  per viewport. Tab activation retains mounted composer/scroll state and requests
  catch-up rather than reopening the view. An application-level Send ledger stays
  alive independently of page mounts. The application transport multiplexes all
  viewport subscribers over one SSE stream.
- Backend owns a registry of view IDs, with independent paging cursors, loading
  queues and authoritative event projection. `open.secondary=true` registers an
  additional viewport without replacing primary selection. Legacy/default open
  still replaces only the primary view. Row RAM and native Session remain shared
  by conversation, never copied into Host or duplicated per tab.
- `release_view(conversationId, viewId)` is idempotent presentation cleanup. A
  wrong owner cannot release another view. It never cancels a Send, closes a
  native runtime/terminal, removes a conversation or drops its timeline.
- X unmounts the page and stops its observers/resync immediately. A Send already
  submitted continues to its receipt, then the page releases its backend view and
  clears its display buffer. Terminal ownership/recovery remain application-owned.
  Reopening allocates a fresh view ID and reads current backend state.
- Read-only folder watchers are shared per displayed conversation and released
  when its last viewport closes. Deletion is a separate backend operation and
  closes all corresponding pages through the generic presentation port.

## Regression commands

```sh
bun test host/desktop/test/owner-pages.test.ts host/desktop/test/extension-tabs.test.ts
bun test package/chat-workspace/tests/sidebar-navigation.test.tsx package/chat-workspace/tests/sidebar-transport.test.ts
bun test package/chat-workspace/tests/sidebar-views.test.ts package/chat-workspace/tests/open-send-latency.test.ts
node package/chat-workspace/tests/sidebar-renderer.browser.cjs --dom-only
node package/chat-workspace/tests/sidebar-renderer.browser.cjs
```

The production-renderer fixture composes the real SDKs and Host tab owner against
an explicit fake HTTP peer. It checks independent drafts, switching without
remount, a Send receipt pending across X, preserved main chat, fresh view identity
on reopen and a single SSE connection. It also verifies both exclusivity banners,
blocked history/hidden-tab navigation, restored active selection and successful
main/sidebar opening once the other surface releases the conversation. The backend fixture uses a fake native
Session and real conversation store; it asserts release does not invoke native
cancel/close and that an active Send is still available on reopening.

No checker, lint baseline, permission enforcement or native lifecycle rule is
changed by this feature. Native/persistence tests still require their ordinary
filesystem capabilities; a journal hard-link failure is an actual failure, not
silently converted to success.
