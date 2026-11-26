# Chat Client SDK extraction

## Boundary

`package/chat-client` owns `@hh/chat-client` 0.1.0: a headless **application-layer**
client, not a deterministic low-level library or a Session runtime. It has no
runtime/peer dependencies, local `file:` dependencies, React, DOM or Node runtime
imports. Source is TypeScript; its public package exposes built ESM/declarations.

| Owner | Responsibility |
| --- | --- |
| `@hh/chat-ui-react` | Presenters, render-buffer implementation, presentation navigation/activity/usage stores, CSS/assets |
| `@hh/chat-client` | Viewport reconciliation, optimistic Send/Cancel, unsettled-Send recovery ledger, explicit resync, history readiness and composer availability |
| `workspace-frontend/src/ui/state.ts` | Inject UI buffers, canonical wire row validator, application viewport limit and error factory |
| `workspace-frontend/src/ui/send_owner.ts` | Preserve the existing storage key and application status wording |
| `workspace-frontend/src/ui/transport.ts` | HTTP/SSE, uploads, wire decoding, SDK model catalog cache composition and read-only-folder events |
| `workspace-frontend/src/ui/transport.ts` (native bridge) | Electron native clipboard/repository/window capabilities |
| Chat Workspace backend / Session / Host | Authoritative history, permissions, tool orchestration, native process lifecycle and terminal proof |

This release deliberately does **not** package HTTP/SSE or backend orchestration as
an independent runtime SDK. The client accepts explicit request/storage/buffer
ports; another application can supply them without mounting React or Electron.
There is no new generic event bus, supervisor, retry/fallback manager or duplicate
source of authoritative history. UI SDK remains independent of Client SDK.

## Preserved contracts

- Exactly one visible buffer. Temporary buffers assemble snapshots; only the
  backend owns the full timeline. Paging and trimming never delete backend rows.
- Caller buffer reconciles stable IDs and preserves row positions; client filters
  stale views and protects live rows/activity/usage/persistence from late resync.
- HTTP Send acceptance is not terminal proof. Durable draft backup remains until
  the authoritative native outcome; orphan recovery restores input, never resends.
- Existing application ledger key `hh.chat_workspace.unsettled_sends.v1` and data
  are unchanged. Uploaded image IDs and explicit MCP labels survive recovery.
- Caller supplies access-write barriers, active Send identity and correlated
  native terminal proof. SDK cannot grant permissions or cancel a Session on UI
  disposal. Stream subscription cleanup belongs to its application owner.
- Generated SDK validation errors use six fields. Application adapters retain the
  canonical wire validator/error factory, and normalize external exceptions with
  `@hh/error-contract`; SDK forwards dependency failures without flattening them.
- Wire/DB/native protocols, model routing and Host lifecycle are unchanged.

Two client-boundary corrections accompany extraction: structural `clear/trim`
events received during resync are now tracked outside the per-row ID condition;
`forget` releases failed-Send filtering. Stale-view Cancel rows cannot replace a
new view's provisional Cancel intent. These are covered by SDK regression tests.

## Development

```powershell
npm --prefix package/chat-client ci
npm --prefix package/chat-client test
npm --prefix package/chat-client run typecheck
# Produce an artifact for an independent application:
npm --prefix package/chat-client pack
```

The artifact consumer test installs the real tarball **offline**, with no runtime
dependencies, in a temporary fixture under the SDK owner. It runs plain Node and
compiles a consumer with ES2022-only types (no DOM/React). It does not claim an
outside-repository installation test. Production and integration consumers import
only the SDK public package, not its mutable source tree.

## Application integration

`chat:install` installs/builds the Client SDK before packing it into composition,
using the same `install-links=true` boundary as the UI SDK. Every owner retains
its own node_modules; never create a junction or manually copy artifacts into it.
`chat:check` and `verify:semantic` include the standalone Client SDK suite.

After building an updated SDK artifact, reinstall the application's packed copy
before testing the integration. A source rebuild alone does not update an already
installed `file:` dependency. Keep versioned artifacts and lockfiles in sync.

For this extraction, once concurrent npm/build processes have finished, rebuild
and restore the composition from its updated committed/working-tree lockfile:

```powershell
npm --prefix package/chat-client run build
npm --prefix workspace-frontend ci --ignore-scripts --no-audit --no-fund
npm --prefix workspace-frontend run typecheck
npm --prefix plugins/chat-workspace run typecheck
npm --prefix plugins/chat-workspace run typecheck:backend
npm --prefix plugins/chat-workspace run test:client-sdk
npm --prefix plugins/chat-workspace run test:ui-sdk
npm run chat:build
```

Stop at the first failure; do not switch from failed `ci` to another install
strategy, copy package files, use `--force`, or change permissions to hide a
concurrent filesystem conflict. An ordinary `npm install` of an unchanged local
manifest can retain the old packed copy; it is not proof of a refreshed artifact.
