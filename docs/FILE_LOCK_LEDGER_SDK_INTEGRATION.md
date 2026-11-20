# Native File Lock and File Change Ledger SDK integration

## Producers and public boundaries

- `package/native-file-lock` → `@hh/native-file-lock`: explicit native executable
  configuration, line-protocol client, per-handle FIFO, native error forwarding,
  close/rollback resource lifetime and platform-specific contention classification.
  Node builtins only at runtime. No native binary is shipped; the caller supplies
  the compatible native file_lock entry. The SDK never discovers/builds/installs it.
- `package/file-change-ledger` → `@hh/file-change-ledger`: normalized operation
  registration, confirmed per-operation outcomes, deterministic execution ordering,
  isolated snapshots, supplied-content totals, inverse edit planning and explicit
  per-edit Undo result application. No Node/DOM/platform/runtime dependencies.

Neither producer imports application types, Session, another repository SDK, source
aliases or sibling node_modules. Each ships ESM/types from its package root only.
They own `npm ci`, `npm run build`, `npm run typecheck`, `npm test`, `npm pack`.
There are no install hooks or implicit application builds. Consumer declarations
work with ES2022 and no Node/DOM type packages (including the Node client's public
API). Node >=22 is the producer build/test runtime.

## Application composition

### Native lock

Desktop `backend/file_lock.ts` retains executable discovery and local reader/lease
coordination. It borrows the SAME opening/live handle's FIFO and waits for close
proof before a fresh synchronized read. This existing ownership policy is not moved
into the SDK. `access.ts` retains repository JSON validation, atomic permission
updates, lease/pending state and release/restore policy.

CLI `cli/runtime/src/lib/file-lock-api.ts` resolves its installed executable and
configures the public SDK. `session-access-lease.ts` still owns contention waits,
retry limits, orphaned access handling and actual permission decisions. These are
not hidden in the SDK. The Desktop and CLI adapters preserve their diagnostic layer
names; native six-field failures are forwarded unchanged.

The plugin's npm-installed SDK artifact serves the integrated CLI through normal
Node package lookup; the CLI manifest additionally declares its direct dependency
for standalone installation. No source/dist alias or SDK node_modules junction is
used. The CLI's existing Bun/package-manager lifecycle is separate from the SDK's
npm lifecycle. Chat installer continues to own the application dependency graph;
it installs packed SDK artifacts into both composition and plugin owners.

### Confirmed file changes and Undo

`backend/file_undo.public.ts` keeps native/ToolRuntime/Execute decoding and proof
validation, canonical path resolution/authorization, manifest compatibility, durable
attempt history, clock/attempt IDs, process execution, UI callbacks, retry selection
and final durable completion confirmation. The SDK cannot grant access, invoke
edit_file, retry a failed edit or fabricate completion.

The native adapter supplies normalized operation paths and explicit execution
ordinals. A single SDK ledger owns confirmed operation aggregation; the adapter
no longer maintains a second applied/grouped change ledger. Native parent/child
routing metadata remains in the adapter to validate actual Execute outcomes.

The SDK plans inverse replacements in reverse original order, including repeated
edits of one file. The application selects eligible failed indexes, authorizes each
path, executes ONE native batch, feeds each actual outcome to the SDK and persists
its result before notifying observers. Durable `confirmFileUndo` stays application
owned. Write operations without previous content do not acquire invented Undo.
Additions/deletions remain supplied-content counts, not Git diff statistics.

No native/wire/permission/Session lifecycle contract changes. No deployment or
running-application restart is part of this extraction.

## Install and verification

`npm run chat:install -- --plan` shows producer builds before packed consumers.
`npm run chat:install` installs them with `--install-links=true`; never manually copy
SDK source/build output into a consumer. After SDK edits, build and reinstall its
artifact before building the app. Root `chat:check` includes both SDK suites.

Independent consumers are real npm tarball installs with empty offline caches.
Fixtures and test files live INSIDE each SDK project in ignored `.test-artifacts/`
and are removed in finally. Node filesystem permission mode denies source/ancestor
node_modules access for import/runtime isolation. The native client additionally
runs a separate installed consumer against a copied protocol peer; this is not
claimed to sandbox a native executable. Cross-drive/UNC path cases are tested.
Production assets and native executables are not moved outside the repository.

Root quick verifies each source boundary and integration guardrails. Root semantic
adds each SDK's typecheck/build/contracts/packed consumer plus real application
File Lock and File Change/Undo contracts, retaining every previous gate.

Owner commands:

```sh
npm --prefix package/native-file-lock test
npm --prefix package/file-change-ledger test
bun test package/chat-workspace/tests/repository-read-race.test.ts
bun test package/chat-workspace/tests/file-undo.test.ts package/chat-workspace/tests/file-changes-execute.test.ts
bun test plugins/chat-workspace/cli/runtime/test/file-lock.test.ts
npm run verify:quick
npm run verify:semantic
```

CLI native tests use the existing application executable resolver. In a repository
build environment set `HH_EXECUTABLE_DIR` explicitly to that build's executable
directory when it differs from the installed per-user location. Do not change the
SDK to search/fallback across locations or skip native tests on a failed lookup.
