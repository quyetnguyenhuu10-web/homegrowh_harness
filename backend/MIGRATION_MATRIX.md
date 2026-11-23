# Chat Workspace — root backend migration matrix (2026-11-19)

> Historical record of the former Chat-to-Root migration, **not the current
> ownership map on `feat/root-independent-sandbox-next`**. Root's legacy Host,
> Workspace server, projection and unused workers have been removed from the
> isolation branch. See [ROOT_ISOLATION.md](./ROOT_ISOLATION.md) for current
> Root-only ownership, setup and verification.

> Package names in the historical tables below (including
> `@hh/chat-workspace-backend`) are superseded. The current Root identities
> are **`@hh/root-backend`** and **`@hh/root-session`**; Chat alone retains
> **`@hh/desktop-session`**.

Canonical Session/DB/HTTP/SSE/native implementation now lives under
backend/src. Only thin compatibility entrypoints remain under the old
package/chat-workspace location. UI code remains outside backend/.

## Moved canonical source

| Original | Destination | Scope |
| --- | --- | --- |
| package/chat-workspace/src/backend/*.ts, 55 files excluding catalog.test.ts | backend/src/backend/*.ts | Host Public, model/session, send, interventions, history, timeline, transcript, images, file undo, terminal, config, worker handlers, fonts and repository policy |
| package/chat-workspace/src/runtime.public.ts | backend/src/runtime.public.ts | Original process/Session/MCP bootstrap, LibraryRegistry, worker service and workspace_ready message |
| package/chat-workspace/src/server.public.ts, server.shared_leaf.ts, server.contract.ts | backend/src/ | Original HTTP JSON, SSE, bearer/static assets and server lifecycle |
| package/chat-workspace/src/database_service.worker.public.ts, database_service.worker.ts | backend/src/ | Canonical SQLite worker entry and handler |
| package/chat-workspace/src/native_mcp_peer.contract.ts, readonly_folder_event.ts | backend/src/ | Type-only IPC/event contracts |
| package/chat-workspace/src/prompt/WORKSPACE_ACTIVE.md, GUIDE_TOOL.md | backend/src/prompt/ | Original backend prompts, config.ts points at new trusted root path |
| package/chat-workspace/lib/manager_conversation/src/manager_conversation.shared_leaf.ts | backend/src/backend/manager_conversation.shared_leaf.ts | Single repository creation/identity/rollback implementation |

The **55 exact backend source filenames** are:

active_model.ts, agent_message.ts, attachment_store.contract.ts,
attachment_store.ts, capability.ts, catalog.ts, config.contract.ts, config.ts,
context_usage.ts, custom_fonts.contract.ts, custom_fonts.public.ts,
custom_fonts.ts, display_projection.contract.ts, display_projection.ts,
extension_control.ts, file_undo.public.ts, file_undo.shared_leaf.ts,
first_ai_row.shared_leaf.ts, generated_image_output.contract.ts,
generated_image_output.ts, generated_image_row.shared_leaf.ts,
history_recovery.ts, host.history.support_public.ts,
host.models.support_public.ts, host.public.ts, host.send.support_public.ts,
host.types.ts, image_assets.ts, intervention_proof.contract.ts,
intervention_proof.ts, intervention_queue.ts, model_catalog_cache.ts,
model_registration.public.ts, model_registry.contract.ts, model_registry.ts,
paging.ts, previous_context.ts, readonly_folder_watch.ts,
send_lifecycle_owner.contract.ts, send_lifecycle_owner.ts, send_outcome.ts,
send_request_owner.ts, session_config.ts, session_current_from_input.ts,
session_event_owner.ts, session_event_record.shared_leaf.ts,
session_row_ram.ts, session_row_ram.worker.public.ts,
session_row_ram.worker.ts, terminal_reply_frames.ts, terminal.ts,
transcript_identity.shared_leaf.ts, transcript.ts, ui_state.contract.ts,
ui_state.ts.

New backend-specific sources:
backend/src/managed_conversation.public.ts (public façade for legacy
manager-conversation); backend/src/paging_limits.shared_leaf.ts (immutable
paging compatibility values); backend/src/fonts/font_metadata.contract.ts
(type-only copy); backend/src/backend/manager_conversation.contract.ts
(type-only copy); backend/tests/catalog.test.ts (moved catalog test);
backend/tests/relocation-runtime.test.mjs (Node native-worker/build assertions).

## Legacy compatibility — no duplicate Session/DB source

| Retained old path | Responsibility |
| --- | --- |
| package/chat-workspace/src/backend/host.public.ts | Thin re-export from @hh/chat-workspace-backend/host |
| package/chat-workspace/src/runtime.public.ts | Thin re-export from @hh/chat-workspace-backend/runtime |
| package/chat-workspace/src/server.public.ts | Thin re-export from @hh/chat-workspace-backend/server |
| package/chat-workspace/lib/manager_conversation/src/manager_conversation.public.ts | Thin re-export from @hh/chat-workspace-backend/managed-conversation |
| package/chat-workspace/src/readonly_folder_event.ts | Type-only UI-facing declaration; zero runtime logic |
| package/chat-workspace/src/paging_limits.shared_leaf.ts | UI's original constants, checked against backend and SQLite pager; future shared public contract needed |
| package/chat-workspace/src/fonts/font_metadata.contract.ts | Unchanged type-only UI contract |
| package/chat-workspace/src/ui/** and plugins/chat-workspace renderer | Unchanged UI ownership |
| package/chat-workspace/internal/session and internal/event_dispatcher | Existing independently packaged, public dependency APIs, not copied implementation |
| plugins/chat-workspace/scripts/build-backend.mjs | Runs canonical backend builder, copies byte-identical compiled artifacts to old Host path |

The one-time script backend/scripts/rebase-legacy-tests.mjs rebased **87**
test files that referenced physically old private sources; source test logic
was not rewritten to hide failures.

## Public API and server executable contract

- Root package name: **@hh/chat-workspace-backend**; public subpaths:
  **./runtime**, **./host**, **./server**, **./managed-conversation**.
- Canonical process entry: **backend/dist/main.mjs**.
- Sibling compiled artifacts: **backend/dist/runtime.mjs**,
  **backend/dist/database_service.worker.mjs**,
  **backend/dist/session_row_ram.worker.js**,
  **backend/dist/terminal_delta.worker.js**.
- Legacy Host entry: **plugins/chat-workspace/dist/backend/main.mjs**.
  Both builds use the canonical root backend bundle and worker sources.
- Spawn only in **Electron Node with ELECTRON_RUN_AS_NODE=1**. Plain Node or
  Bun must fail the original process.versions.electron/versions.bun gate.
- Existing environment contract is unchanged: HH_DESKTOP_ROOT,
  HH_DESKTOP_WORKSPACE, HH_DESKTOP_CONVERSATION, HH_DESKTOP_RUNTIME,
  HH_DESKTOP_DATABASE_ROOT, HH_DESKTOP_MCP_CONFIG, HH_DESKTOP_MODEL_GRANT;
  optional HH_WORKSPACE_HOST_STDIN=1 means shutdown on stdin EOF. The original
  SIGINT/SIGTERM/SIGHUP cleanup is unchanged.
- Original startup signal remains one JSON stdout line with type
  workspace_ready and the actual tokenized URL, optional remote_url.
  Server must validate this child event, not invent readiness. Original
  error contract is emitted as JSON to stderr. Private HTTP /api and /events
  are still the original backend wire API.

## Verification and limitations

- Root build backend/scripts/build.mjs PASS.
- Legacy plugin backend build PASS, byte-identical compiled runtime/workers.
- Backend and old Chat Workspace TypeScript typecheck PASS.
- Plugin backend TypeScript typecheck PASS.
- npm --prefix backend test: **20/20 PASS** (6 Node worker/runtime/guard/
  artifact/paging-parity tests and 14 Node 24 catalog tests (esbuild-compiled TypeScript)).
- Legacy manager-conversation Public test: **8/8 PASS**.
- Strict repository source-boundary gate: **0 violations**, no rule changes.
- Targeted old Bun tests are not a full clean regression proof:
  The legacy UI test harness under Bun 1.3.14 cannot load node:sqlite for selected native DB/Session tests (the backend test runner uses Node 24 exclusively);
  two additional independent test failures concern Host MCP source-text
  assertions and absent plugins/github panel assets. The failing tests were
  not removed or weakened.
- Multi-device primary view selection is not isolated: the moved Host Public
  still contains a global primaryViewId and secondary:false can release a
  previous device view. This must get authenticated per-client scope before
  a shared multiuser backend can be exposed; V0 remains fail-closed.
- Backend SSE still sends data-only events without a durable backend-issued
  sequence/replay/ACK. Source relocation is not four-hop exact replay.
- Backend requires the original native Session executable/configuration and
  Desktop static assets at plugins/chat-workspace/dist/desktop. Do not claim
  full native concurrency acceptance until the server-owned process/clients
  are validated.
- The temporary 120/240 paging constants in UI/backend and the independent
  SQLite history pager are protected by a cross-owner parity test. A common
  public data contract can replace these literals later without copying
  Session/DB implementations.

## Backend test runtime correction

The backend package now runs all 20 tests under Node 24 using node:test and node:assert/strict. Catalog TypeScript tests are compiled with esbuild into backend/dist/catalog.test.mjs. No Bun test runner, Bun.build, @types/bun or bun:test dependency remains in backend/. One legacy database worker test is now also executed in Node 24 with esbuild. The process.versions.bun check is intentionally retained solely to reject an unsupported production runtime.


