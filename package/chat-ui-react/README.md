# @hh/chat-ui-react

Browser/React presentation SDK extracted from Chat Workspace. Owns chat/composer
rendering, navigation, tool/Markdown/terminal presentation, CSS, icons and
Vietnamese/English dictionaries. It does **not** own HTTP/SSE, SQLite, Session,
permission decisions, native processes or Host lifecycle.

```tsx
import { ChatContainer, ChatComposer } from "@hh/chat-ui-react"
import type { ChatRenderItem } from "@hh/chat-ui-react/types"
import type { ComposerSelectionPort } from "@hh/chat-ui-react/selection-port"
import { createChatRenderBuffer } from "@hh/chat-presentation-core"
import * as selection from "@hh/composer-selection-core"

// Application composition, NOT dependencies of the React SDK:
const renderBuffer = createChatRenderBuffer<ChatRenderItem>()
const selectionCore: ComposerSelectionPort = {
  ...selection,
  validateComposerItems: items => selection.validateComposerItems(items, { allowEmptyModels: true }),
}
const inputBuffer = { push(input) { /* application dispatches the request */ } }
// <ChatContainer composerComponent={ChatComposer} selectionCore={selectionCore}
//   renderBuffer={renderBuffer} inputBuffer={inputBuffer} />
```

The application supplies the independent `composerComponent` capability along
with authoritative rows, request/input buffers, callbacks,
image/directory loaders and clipboard operations. Recovered composer input is a
data-only presentation contract; its durable ledger remains application-owned.
React and React DOM are peers, never bundled private copies. Host integrations
are explicit optional callbacks: `ChatContainer.mountOverviewAction(slotId)`
returns a disposer; `ConversationSplitLayout.onLayoutStateChange(state)` reports
presentation layout. The application owns the actual Host bridge.

## Conversation header as an independent SDK component

`ChatContainer` displays its title header by default, keeping existing
standalone consumers unchanged. For an embedded conversation whose **Host tab**
displays the title, pass `showHeader={false}` to `ChatContainer` (or
`LazyChatContainer`); the SDK's loading skeleton also omits the header.
Transcript, composer, scroll mechanics and Session callbacks are unaffected.

If a caller needs the same header separately, import
`ChatConversationHeader` from `@hh/chat-ui-react/header`:

```tsx
import { ChatConversationHeader } from "@hh/chat-ui-react/header"
// <ChatConversationHeader title="Conversation title" newChatLabel="New chat" />
// <ChatContainer {...ports} composerComponent={ChatComposer} showHeader={false} />
```

The header component is presentation-only. It does not query or persist titles.
An extension retrieves the authoritative title from Chat Workspace using the
Host-scoped `VendorConversationAPI.getTitle({ conversationId })`, with
`createVendorConversationTabTitle` from `@hh/desktop-protocol/vendor-title`
providing lifecycle-safe tab updates and refresh after a catalog rename.

## Headless migration in 0.3.0

Buffers, activity factories, retry/image handles and selection/search operations
moved to independent headless SDKs. `ChatContainer` and `ChatComposer` now require
an explicit `selectionCore` port; `ModelMenu` requires `searchModels`. See the
[public API migration and reinstall commands](../../docs/PRESENTATION_COMPOSER_SDK_INTEGRATION.md).
No SDK imports the implementation of another SDK.

## Navigation activity

`createConversationActivityState()` from `@hh/chat-presentation-core` separates local Send intent from Host truth.
Call `beginPending(conversationId, sendId)` when submitting and retain its rollback
for rejected submissions. `ConversationNavigation` uses `isBusy()` to show a spinner
for either a pending submission or Host-reported running Send, even after selection
changes. The first matching Host activity clears the pending hint; an HTTP ACK alone
does not. `isRunning()` and `running()` still reflect only Host lifecycle, never
local intent, so Session controls and intervention routing remain authoritative.
`forget(conversationId)` clears both kinds of presentation state.

## Build and use

Monorepo integration and the exact npm commands: [Chat UI SDK integration](../../docs/CHAT_UI_SDK_INTEGRATION.md).
Develop this SDK with standard npm commands **in its own package directory**:

```powershell
cd D:\homegrowh_harness\package\chat-ui-react
npm ci
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

`npm ci` installs declared dependencies, `npm run build` compiles the SDK,
and `npm pack` produces an installable versioned tarball; these are distinct
operations. None installs Chat Workspace, MCP Workspace, Session or Electron.
The application's `chat:install` is a separate repository-specific bootstrap,
not part of the SDK's build or consumer installation interface.

The SDK has **no `@hh/*` or `file:` dependency**. Its presentation input
contracts live in `src/presentation/presentation_contract.ts` and are exported
through `@hh/chat-ui-react/types`. The caller owns conversion from its wire
types, canonical error normalization, and optional file icon resolution.
React/React DOM remain peers; third-party UI packages remain normal dependencies.
The SDK emits ordinary ESM, declarations and component-relative CSS/SVG/PNG/JSON.
To distribute a built version locally run `npm pack` in this package and
install the resulting `hh-chat-ui-react-<version>.tgz` in the consuming
application with `npm install <tarball-path>`. The package currently has
`private: true`, so this is **not** an npm registry release. Publish/version
management is a separate responsibility, not a step of `build`.
After rebuilding and changing the version, reinstall the packaged artifact in
the consumer; do not depend on the SDK's mutable source or a junction.
Consumers need a browser bundler with CSS/SVG support, not Bun or a TS runtime.
Public subpaths are enumerated in package.json; imports into src/ are unsupported.
`/types`, `/locale`, `/typography` and `/selection-port` remain public contracts
or helpers. Removed headless subpaths are documented in the 0.3.0 migration;
backend publishers import handles from `@hh/chat-presentation-core` directly,
not through React. That package is not a provider or native Session owner.

`npm test` checks boundary closure and an installed artifact consumer. Existing
presentation regression tests remain in plugins/chat-workspace/test during the
migration and test this SDK's source; application integration tests stay there.
Run them via `npm --prefix plugins/chat-workspace test` (or from the repository
root use `bun test --preload ./plugins/chat-workspace/test/react-peers.ts plugins/chat-workspace/test`).
This aliases real React peer exports across source-package roots; it does not
replace hooks or bypass application assertions. Installed artifact tests do not
use that alias.
`npm run build:styles` regenerates Streamdown utility CSS using the SDK's own
Tailwind input and dependencies. Application typography overrides remain owned
by the Chat Workspace launcher.
`@hh/chat-ui-react/skeleton.html` is generated during the SDK build and shipped
as a standalone public asset. Consumers load this static HTML without invoking
React SSR or resolving the SDK's private dependency tree.

Wire/error contracts, render row identity and Session/DB lifecycle are unchanged.


## Text appearance preferences

`@hh/chat-ui-react/appearance` exports `TextAppearance`,
`DEFAULT_TEXT_APPEARANCE`, `getTextAppearance`, `setTextAppearance`,
`subscribeTextAppearance`, `useTextAppearance` and `isTextAppearance`.
The five independent targets (`ai`, `user`, `tool`, `repository`, `conversation`)
contain `{ fontFamily: string, color: string }`; empty strings retain theme defaults.
Snapshots are immutable and renderer-local. `PersonalizationWorkspace` exposes an
Appearance panel and `onTextAppearanceChange(snapshot)` after updating the store.
The application must persist/restore through its existing preferences owner; the
SDK neither stores files nor uses localStorage/downloads fonts.


`PersonalizationWorkspace` additionally accepts application-owned `customFonts`
metadata (`PersonalizationFont`), `fontsLoading`, `onImportFont(file)` and
`onRemoveFont(id)` for its font-file library. Imported font families are included
in all five font suggestion lists. The application owns byte validation/storage,
HTTP, `FontFace` registration/restoration and cleanup; the SDK never installs OS fonts.
