# Desktop wire protocol v1

This package is the process-neutral Host/UI boundary. It imports only the shared
error contract, never Host, plugin implementation, UI or Session code.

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
