# Root-only isolation proof

This document describes the standalone Root implementation integrated on
`feat/root-independent-sandbox-next` from `sandbox-next-20261122` (`a3947a3`).
Its changes were proved first on the destructive isolation branch
`test/root-without-chat-workspace`, where both Chat trees were absent.
**This integration branch retains both Chat Workspace trees** and does not
modify the original `sandbox-next-20261122` or `rust` working trees.
The old migration matrix is historical only.

## Responsibility boundary

- Root owns native Session lifecycle, per-conversation SQLite catalog/storage,
  durable session receipts, native tool-result correlation and HTTP/SSE APIs.
- Root does not start, import, configure, or wait for Chat. Chat may consume
  Root's HTTP endpoints, but only the consumer coordinates Chat workflows.
- `backend/internal/session/` is the genuine Root-owned Session implementation,
  including `terminal_delta.worker.ts` bundled by Root itself.
- The former `@hh/conversation-list` was referenced **only** from the dead
  Chat/Host facade and is not a Root capability. It is not retained in Root.
- Old backend Host/composer/projection/Workspace-server code and their unused
  runtime, database-worker and row-RAM-worker build outputs have been removed.
  Neither compatibility shims nor an empty Chat source tree were introduced.

## Standalone setup and verification

Use Node.js 24 or later. From the source root:

```sh
node backend/scripts/setup.mjs
npm --prefix backend run typecheck
npm --prefix backend test
```

The setup command is self-contained and installs the neutral Error Contract's
authoring toolchain, installs the Root package, builds Error Contract and
builds Root. It never invokes the repository-wide Chat/Desktop installer.
Root's TypeScript project resolves its direct Session and Store contracts from
authored source/type declarations, rather than requiring another package's
pre-existing `dist` directory. `npm test` includes that typecheck gate.

The integration test suite checks that both Chat trees **remain present**, but
Root has zero dependency on their manifests/source/build artifacts, and checks
local process startup, authenticated HTTP endpoints, SQLite recovery, native
Session and tool-result semantics. The destructive isolation branch separately
proved installation/build/process start without either Chat tree or inherited
`node_modules`/prior `dist` outputs.

## Remaining integration work

Repository-wide `npm run verify:quick` and `npm run app` are **full application**
workflows, not Root-only workflows. They exercise separate Chat/Host owners and
cannot replace Root-specific build, typecheck and HTTP tests.

Several `backend/tests/` files remain historical Host/Chat tests outside the
Root-only `tests/root-*.test.mjs` suite. Rehome those tests under Chat ownership;
do not reintroduce dead Root facades to satisfy old test imports. Verify Chat
against Root's HTTP contract independently.

The Root setup builds JavaScript dependencies, not the native C++ runtime.
On a genuinely new Windows machine, configure a checkout-local native runtime
executable and pass its config with `HH_ROOT_NATIVE_CONFIG` when starting
Root. Existing native integration tests use the configured executable and do
not prove a fresh C++ toolchain build.
