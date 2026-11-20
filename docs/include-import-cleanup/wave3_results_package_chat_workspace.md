# Wave 3 — package/chat-workspace (worker 5)

## Result and scope

**Accepted 8 independently verified direct include/import findings removed by this worker** in six existing `package/chat-workspace` source files. Exact owner baseline is 116 direct findings; latest owner count is **107**, including one additional concurrent reduction by another worker in `src/runtime.public.ts` (raw Message Hub import changed to `@hh/message-hub/channel`). Credit for this worker is **8**, not 9. No source rename, facade-only workaround, duplicated implementation, test modification, generated output, checker/allowlist edit or immutable baseline edit was used. The CLI/TUI entrypoints, native Session and terminal identities, retry and cancel ordering, SQLite authority, context/cache handling and six-field HHError payloads retain their original runtime paths and contracts.

## Accepted source paths / real ownership changes

1. `src/backend/host.public.ts`, `src/backend/host.send.support_public.ts` — the existing Host Public creates and passes the canonical `createFileChangeRecorder` to its Send support group, replacing support→`file_undo.public.ts`. The sole file-change ledger implementation, per-call native identity, outcome ordering, durable Undo manifest and error processing stay in `file_undo.public.ts` (**−1 direct**).
2. `src/backend/host.public.ts`, `src/backend/terminal.ts` — Host Public supplies the original `TerminalReplyAssembler` to terminal-command execution. The terminal leaf owns IPC send/ACK/timeout; the assembler owns its existing CBOR frame validation. Removed the terminal→`terminal_reply_frames.ts` import, keeping request IDs, timeout, native executable, payload bytes, and assembler source identity (**−1 direct**).
3. `src/backend/host.public.ts`, `src/backend/terminal.ts` — Host Public passes its existing `error`, `object` and `is_hh_error` functions as a typed terminal wire-validation port. Removed the terminal leaf's direct imports from `protocol.public.ts` and `@hh/error-contract`; no new validator or replacement six-field error formatter exists. The `HubChannel.connect` implementation remains in its previously present terminal source path (see reverted trial) (**−2 direct**).
4. `src/backend/host.public.ts`, `src/backend/host.send.support_public.ts` — Host Public passes its existing canonical `error`, `object` and `filesystemModes` to the Send support group's declaration-only dependency port. Removes the second, runtime import of `protocol.public.ts`, retaining the existing type-only contract, Send approval/error semantics and model/permission choices (**−1 direct**).
5. `src/runtime.public.ts`, `src/native_mcp_peer.public.ts` — the runtime owner supplies `encodeWire`, `decodeWire`, `object` and the already-owned `HubChannel.connect` implementation through explicitly typed interfaces to its native MCP peer. The peer still owns response correlation, Service/HUB receipt validation, lifecycle/cancel and original native errors; no duplicate codec or transport implementation was added. Removes native MCP Public→Desktop Protocol Public and native MCP Public→raw Message Hub leaf imports (**−2 direct**).
6. `src/backend/generated_image_output.ts` — uses the existing stateless `sessionEventRecord` object guard from `session_event_record.shared_leaf.ts` for Session output-image event selector/record decoding. The guard rejects the same null/array/non-object values as the former Desktop `object` predicate; original image bytes, size limits, DSL parser, and public metadata format remain unchanged (**−1 direct**).

The source files edited by this worker (some were already dirty/untracked before Wave 3) are exactly:

- `package/chat-workspace/src/backend/host.public.ts`
- `package/chat-workspace/src/backend/host.send.support_public.ts`
- `package/chat-workspace/src/backend/terminal.ts`
- `package/chat-workspace/src/backend/generated_image_output.ts`
- `package/chat-workspace/src/native_mcp_peer.public.ts`
- `package/chat-workspace/src/runtime.public.ts`

## Audit comparison

Immutable narrow baseline `.verify-audit/include-import-only-baseline-20261107-wave3.json` versus latest read-only audit:

| Diagnostic | Baseline | Latest | New signatures |
| --- | ---: | ---: | ---: |
| Direct include/import, whole repo | 524 | 489 | **0** |
| Direct include/import, this package | 116 | 107 | **0** |
| C++ naming/header pairs | 47 | 26 | 0 observed |
| Parse/resolution blockers | 252 | 251 | 0 observed |
| Narrow include/import cycles | 3 | 3 | 0 observed |

The exact narrow multiset key is `[rule, file, data.target, data.specifier, data.kind, data.reason]`; the nine removed package signatures comprise eight listed above plus the concurrent `runtime.public.ts` Message Hub import migration. Global reductions include concurrent owners and are not credited to this worker.

Broader immutable baseline `.verify-audit/include-import-strict-baseline-20261107-wave3.json`: **1469 → 1388** diagnostics across the repo, package owner **233 → 216**. Exact `[rule, file, full data]` multiset showed **0 new in this package**. One **new global strict diagnostic outside this owner** remains: `CPP_AMBIGUOUS_SYMBOL` for `run_platform` in `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp:32`, with Linux and Windows `run_platform.cpp` candidates. This is owned by another worker; it was reported to prime. The global broad strict `zero new` requirement is therefore not yet satisfied at the latest shared-tree snapshot, despite this worker's zero-new owner checks. The global strict checker remains red from accumulated baseline debt.

## Validation / regressions

| Command / suite | Result |
| --- | --- |
| `npm --prefix package/chat-workspace run typecheck` | **PASS** after final source edits |
| Focused `bun test tests/request-retry.test.ts tests/model-response-proof.test.ts tests/file-changes-execute.test.ts tests/file-undo.test.ts tests/terminal-reply-frames.test.ts tests/server.test.ts` | **52 pass, 0 fail** |
| Other focused package suites including `library_registry.test.ts` | **55 pass, 0 fail** at earlier checkpoint |
| `npm run verify:quick` from repo root | **17/17 checks PASS**, including all 37 guardrail tests and lint/manifest/source checks |
| `git diff --check` for the six scoped source paths | **PASS** for tracked diff; untracked source files retained |
| Full `bun test ./tests` from `package/chat-workspace` (repeated after final edits) | **135 pass, 16 fail, 7 errors** (151 tests, 38 files; red baseline categories remain) |
| Consumer `bun test --preload ./test/react-peers.ts test/generated-image-output.test.tsx test/mcp-host-ownership.test.ts` from `plugins/chat-workspace` (read-only verification) | **6 pass, 1 fail** |

Full package failures include two display terminal-batch checks; Host model-group `emit` fixture shape; two intervention-proof RAM row mismatches involving persisted `sendId` / `timestampMs`; two pause-session timeouts; tool-status UI test expecting `cancel/summary` but now receiving `retry`; Node TypeScript database worker fixture `spawnSync node ETIMEDOUT`; and seven module-resolution/unhandled test errors including missing `src/presentation/...` paths. These match the Wave 2 failure categories and identical 135/16/7 totals, but the suite itself **does not pass**. Consumer generated-image test expects `createSendOutcome.verify` to accept a Send with `request_start`/finish but no model acceptance proof, triggering the existing six-field `model_not_confirmed` error; other six tests passed. This test was not edited or disabled. `verify:semantic` (cross-owner build/install/test) was not invoked during simultaneous worker changes; owner production typecheck, narrow and strict audit, focused and full owner tests, plus root quick were executed.

## Reverted / rejected trials

- Reverted `src/backend/terminal_reply_frames.ts` import of foreign `package/desktop_protocol/src/protocol_primitives.shared_leaf.ts` after the file disappeared under concurrent foreign-owner edits: TypeScript `TS2307`, so original import restored. No foreign file was changed.
- Reverted an experimental terminal Hub connector port that imported raw `lib/message_hub/ts/hub-channel.ts` directly from `host.public.ts`. The swap introduced a new narrow+strict `SOURCE_ROLE_BOUNDARY` diagnostic in Host Public. Restored the prior terminal-owned Hub import and removed the new diagnostic; terminal still receives the assembler and wire validator ports from Host Public.
- On Windows, source files were temporarily locked by a user-mapped section. Edits were applied by exact text checks and atomic local file replacement after ordinary patch/write failed. Temporary `.worker5-tmp` files were removed and the resulting source typechecked. No active runtime was killed.

## BLOCKED_RISK / remaining owner work

- Most backend leaf→`protocol.public.ts` and `@hh/error-contract` edges are coupled to public wire unions (`ChatRenderItem`, `HostEvent`), true shared error schemas, or direct public test/source identities. Relocating them requires public contract ownership in `package/desktop_protocol` or explicit composition ports across every supported caller. Avoid role-only aliases, duplicating the six-field error constructor, or removing existing test entrypoints.
- `src/backend/access.ts`, `catalog.ts`, `file_lock.ts`, `active_model.ts`, model registry and Session preflight/lease/permission handlers own persistent/native locks and trusted repository paths. Cross-leaf changes require paired atomic commit/rollback tests; no unsupported refactor was retained.
- Remaining transcript, display/history, SQLite paging, SDK application adapters and worker source edges require preserving exact stream order, canonical event projection, worker source paths, packed SDK exports and parser errors. Many are source compatibility entrypoints or type contracts; direct reduction alone would conceal design debt.
- Active UI/scroll/typography paths were intentionally left untouched. Linux source files were skipped. The remaining 107 scoped narrow findings are unresolved baseline debt; 20–35 owner reductions were not safely demonstrable without expanding the public contract/other owner scope.
