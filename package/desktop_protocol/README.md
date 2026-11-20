# Desktop wire protocol v1

This package is the process-neutral Host/UI boundary, never dependent on Host,
plugin implementation, UI or Session code. Runtime codecs remain in the root
entry; `@hh/desktop-protocol/types` is declaration-only, with no runtime export.
It contains the wire representations, including the unchanged six-field HHError
shape (compiler-checked against `@hh/error-contract`), not a new error schema or
normalizer. The root entry keeps its existing type exports for compatibility.

### Vendor conversation title API

An installed vendor extension receives a **Host-scoped**
`VendorConversationAPI`. Calling `getTitle({ conversationId })` asks the
Chat Workspace backend for the current name; the backend validates that the
conversation belongs to that vendor. When the queried conversation is the
vendor's currently open one, Host updates that vendor's tab using the verified
backend response. Extensions cannot directly publish arbitrary tab titles.

`subscribeTitles(listener)` fires on Chat Workspace catalog changes (such as
renames). The public `@hh/desktop-protocol/vendor-title` helper
`createVendorConversationTabTitle(api)` tracks the selected ID, fetches again
after changes, ignores stale callbacks, and unsubscribes on disposal. It never
owns SQLite, changes a conversation name, or closes a Session.

Message Hub addresses are `desktop.host.requests` and `desktop.ui.events` inside
one Desktop-owned Hub endpoint. Requests carry `{version:1,id,request}`; replies
carry `{version:1,id,result:{value,error}}`. Events carry `{version:1,event}`.
`boot` identifies the startup response. Other request IDs are UUIDs. Wire payloads
are UTF-8 JSON; native bigint diagnostic values are decimal strings, and byte
arrays use a single `$bytes` envelope. Service RPC remains on its own public
Plugin Service protocol and addresses.

`conversationId` is the owner, `sendId` identifies one Send, and `viewId` identifies
one selected render window. Render and page responses always carry their view;
activity events are conversation-scoped and do not depend on the selected view.
`running` begins an accepted Send; `completed` follows Session cleanup and durable
dispatcher flush; `failed` terminates an unsuccessful Send and is accompanied by
the unchanged six-field error tree. UI decides how to diff/render these messages.

Hub acceptance/delivery is transport acknowledgement, not database commit or a
render-buffer acknowledgement. The Session/terminal dispatcher retains its own
processed cursors. No automatic reconnection or stronger crash-delivery promise
is added by this wire contract.
