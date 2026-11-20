# Vendor conversation navigation

## Data API

The metadata SDK `@hh/conversation-list/vendor` exports
`queryVendorConversations(catalog, { extensionId, repositoryPath? })`.
Chat Workspace supplies its existing live catalog snapshot; this operation does
not create a second catalog, navigation source, SQLite database or Session.
Extensions never call this SDK or read conversation storage directly.

Chat Workspace exposes authenticated operations through the existing scoped
`EmbeddedViewContext.conversations` API:

- `query({ extensionId?, repositoryPath? })`: all conversations associated with
  the calling vendor, across repositories, optionally narrowed to one repository.
  Supplying another extension ID is rejected. Host identity is authoritative.
- `repositories()`: the repositories Chat Workspace already knows, as
  `{ path, name }[]`. This does not register or add a repository.
- `create({ repositoryPath })`: creates in any repository returned by that API,
  not merely the active repository. Backend rejects an unknown repository. It
  executes the same `createCatalogConversation` creation branch as ordinary chat,
  adding only the authenticated vendor association.
- `open({ conversationId, target: "extension_panel" })`: displays inline inside
  the vendor's existing extension panel; never creates a conversation tab.

## Extension UI

Codex and Antigravity own their navigation UI. No Chat UI SDK renderer or React
root is used by the extensions. Their three-dot menu includes `Xem hội thoại`.
It opens an absolutely positioned, full-extension-panel overlay, not a dialog or
Host-wide modal. It queries Chat Workspace when opened and renders groups by
repository, title search and conversation selection. `Tạo chat mới` uses a select
populated only from `repositories()`. There is no add-repository control and no
active-repository subscription that creates conversations automatically.

Selection and successful creation call the Workspace open API and close the
overlay, revealing the chat inline in the same extension panel. History, metadata,
model validation, database and Session ownership remain unchanged. Three-dot
buttons are 26px with 16px SVGs, vertically centered in the 52px conversation header.
