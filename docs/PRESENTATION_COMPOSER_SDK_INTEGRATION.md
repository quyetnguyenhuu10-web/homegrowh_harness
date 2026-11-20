# Headless Presentation / Composer SDK integration

## Packages and owners

- `package/chat-presentation-core`: `@hh/chat-presentation-core@0.1.0`.
  Generic presentation buffers, context/activity observables, conversation activity,
  caller-driven retry/image display handles. No execution or native lifecycle.
- `package/composer-selection-core`: `@hh/composer-selection-core@0.1.0`.
  Validation, option resolution/defaults, selection, restoration and model search.
- `@hh/chat-ui-react@0.3.0`: React/DOM presentation, receives `selectionCore` through
  `ChatContainer`/`ChatComposer` props; `ModelMenu` receives `searchModels`.
  No `@hh/*` or `file:` production dependency was added to this SDK.

All SDKs import only their own implementation. The application composes their
public packages. Runtime/peer dependencies of the two headless SDKs are empty;
ES2022-only declarations do not need DOM, React, OpenTUI or Node types.

`package/chat-workspace/src/ui/presentation.ts` binds generic buffers to public UI
row types and composes selection operations. It explicitly permits an empty model
catalog during restoration. It also connects image handles to the render-buffer
port. Backend publishers import retry/image handles directly from the headless
package, not a React package. Retry settlement supplies `Date.now()` in the caller,
only after an existing real model/native proof; SDKs contain no implicit clock.

The CLI TUI is an application package, not a standalone generic SDK. Its small
adapters consume the same public headless packages, retaining its strict non-empty
catalog requirement. Its buffer requests `{reconcile:false,snapshot:'live'}`;
Desktop uses default ID reconciliation and copied snapshot arrays. No TUI behavior
is silently switched to React reconciliation. Direct-dependent selection resets
remain the default; transitive cascading is available only on explicit SDK request.

## React migration (intentional public API version 0.3.0)

Removed headless factories/operations from React's root and the `/buffers`,
`/composer-state`, `/retry-handle`, `/image-generation`, `/image-handle` subpaths.
`/navigation/activity` retains presentation types, not a duplicate state factory.
Activity/navigation renderers remain React-owned. Navigation selection state and
thinking/tool/compaction renderer adapters are outside this extraction.

```tsx
import {ChatContainer} from '@hh/chat-ui-react'
import type {ChatRenderItem} from '@hh/chat-ui-react/types'
import type {ComposerSelectionPort} from '@hh/chat-ui-react/selection-port'
import {createChatRenderBuffer} from '@hh/chat-presentation-core'
import * as selection from '@hh/composer-selection-core'

const selectionCore:ComposerSelectionPort = {
  ...selection,
  validateComposerItems: items => selection.validateComposerItems(items, {allowEmptyModels:true}),
}
const rows = createChatRenderBuffer<ChatRenderItem>()
// <ChatContainer selectionCore={selectionCore} renderBuffer={rows} inputBuffer={inputBuffer}/>
```

The React component still enforces its three-permission-control layout limit.
The selection SDK never authorizes access, performs Send, fetches providers or
chooses caller recovery/persistence policy. UI owns focus, keyboard, layout and
DOM. Native Session, worker handoff, DB receipts and execution remain unchanged.
The Timeline SDK still owns ordered history/window semantics; presentation
buffers are not an alternative authoritative history store.

## Build / reinstall (PowerShell, repository root)

```powershell
cd D:\homegrowh_harness
npm run chat:install
if ($LASTEXITCODE -ne 0) { throw "chat:install failed" }
npm run chat:build
if ($LASTEXITCODE -ne 0) { throw "chat:build failed" }
```

`chat:install` installs and builds both new SDKs before application consumers. The
consumer `npm ci` replaces installed copies from their public packed `file:`
packages. Do not manually copy SDK source/dist into node_modules or create a
junction. SDK builds are not deployment or application restart operations.

### Optional: explicitly remove installed copies before reinstalling

Normally unnecessary because `chat:install` already uses `npm ci`. These commands
remove package copies only, retaining the declarations and lockfiles:

```powershell
npm --prefix package/chat-workspace uninstall --no-save --package-lock=false @hh/chat-ui-react @hh/chat-presentation-core @hh/composer-selection-core
if ($LASTEXITCODE -ne 0) { throw "composition package removal failed" }
npm --prefix plugins/chat-workspace uninstall --no-save --package-lock=false @hh/chat-ui-react @hh/chat-presentation-core @hh/composer-selection-core
if ($LASTEXITCODE -ne 0) { throw "launcher package removal failed" }
npm run chat:install
if ($LASTEXITCODE -ne 0) { throw "chat:install failed" }
npm run chat:build
```

This does NOT uninstall the Host extension or delete conversations, credentials,
config or user assets. Extension uninstall/reinstall is a separate Host-owned flow.
The agent does not perform either deployment or restart automatically.

## Verification

- Presentation Core: 18/18 tests, including offline tarball installation with an
  empty cache, source-read denial and NodeNext/Bundler declaration consumers.
- Selection Core: 16/16 tests with equivalent artifact isolation checks.
- React SDK: 4/4 tests, including real packed UI plus caller-composed headless
  artifacts rendered in Node and bundled for browser. No manual package copies.
- Both new SDKs and React SDK typechecks pass.
- Root quick verification: 17/17 checks (36 guardrail tests).

Full application build/typecheck/semantic verification is NOT claimed complete:
reinstalling the two existing application node_modules trees failed with EPERM
in the tool environment, leaving those dependency trees incomplete. Additional
write access was denied; no ACL changes, alternate source aliases or manual
node_modules copies were used to bypass that denial. Run `chat:install` on the
host before application checks/build. This is not a claim of a host baseline bug.

Bun 1.3.14 crashed on `bun install --lockfile-only` in the TUI. The two local file
entries and workspace name in its existing bun.lock were updated to match the
manifest using its existing local-package format; unrelated dependencies were
not upgraded. Integrated CLI resolution uses the launcher's installed public
packages. Root npm installer does not silently take over the CLI's Bun lifecycle.

Fixtures for new/updated SDK tests live under their package `.test-artifacts/`,
not outside the repository. No runtime artifacts or assets are stored elsewhere.
