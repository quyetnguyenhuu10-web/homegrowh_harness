# Wave 6 — package/chat-workspace source-role follow-up

## Result and ownership

Assigned source scope: `package/chat-workspace/**`. This owner performed a read-only dependency/consumer audit and **retained no source edits**. **Incremental direct findings removed by this worker: 0.** No checker, baseline, test or unrelated owner source was edited. The report is the only intended changed file for this owner.

The immutable comparison inputs remain `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323 direct**) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1193 strict**). A fresh in-memory repository scan, using the unchanged `source_inventory.mjs` and `check_source_boundaries.mjs` logic and the narrow gate's exact syntactic import/include filter, reported:

| Exact global semantic `[rule,file,full data]` comparison | Frozen Wave4 | Live Wave6 scan | New signatures |
| --- | ---: | ---: | ---: |
| Narrow direct include/import | 323 | **257** | **0** |
| Narrow `package/chat-workspace/**` direct | 75 | **69** | **0** |
| Full strict diagnostics | 1193 | **1078** | **0** |
| Strict `package/chat-workspace/**` | 184 | **176** | **0** |

The global reduction of 66 direct signatures and the owner reduction of 6 since the frozen baseline were **already present in the shared working tree** before this worker made any change. They are not Wave6 contributions. The owner remains at 69; this attempt did not advance the additional-100 target (a global count of 223 or fewer).

## Inspected boundaries and why no edit was accepted

- **UI transport/Host IPC**: `src/ui/transport.ts -> src/ui/host_adapter.ts` is the single explicit call-site for the three native Host operations. The installed-source guard `scripts/verification/test/chat-workspace-install.test.mjs` opens both files by path and asserts that `host_adapter.ts` owns `window.desktopNative`, that `transport.ts` composes `desktopHostOperations` and that the HTTP/SSE transport never references `window.desktopNative` directly. Physically folding the adapter into the transport would violate those exact source-pinned constraints.
- **UI state and presentation**: `src/ui/state.ts` consumes the renderer-specific `createChatRenderBuffer`, context usage and conversation activity from `src/ui/presentation.ts`. `@hh/chat-client` has a wider row contract than the React renderer; the prior Wave5 attempted type substitution failed TypeScript assignability at `runtime.public.tsx`. Direct UI SDK and plugin consumers also import the source-specific presentation entrypoint. Moving this into an unrelated leaf or changing return types does not preserve that contract.
- **History and display**: `src/backend/display_projection.ts` consumes the canonical Cancel/Retry/Summary row projectors from `src/backend/history.ts`; both have source-pinned direct tests and production callers. Reimplementing these stateful row identities independently would diverge between durable history and live display. A forced injection would require a coordinated change to the directly invoked projection constructor, beyond this owner's source-only scope.
- **Session terminal and dispatcher**: `internal/session/src/session.public.ts` re-exports the independent `terminal_delta.public.ts` entry, which is consumed by `src/runtime.public.ts` and documented package callers. Moving callers directly to another Public entry only substitutes a new Public-to-Public source edge. The Event Dispatcher queue and commit journal have direct callers and fixed byte-snapshot, fsync, ACK, recovery and native error provenance requirements; a module alias or local error normalizer is not a valid reduction.
- **Host filesystem/Session/error contracts**: `backend/access.ts` and `backend/catalog.ts` share a stateful native file-lock owner with source-pinned tests. `backend/file_lock.ts`, `attachment_store.ts`, `active_model.ts`, `send_outcome.ts`, `session_row_ram.ts` and other leaves use canonical `@hh/error-contract` normalization to preserve six-field HHError and native causes. Eliminating these imports solely by copying an error factory or hiding it behind a new facade would change error authority or create transitive dependency debt.
- **Public composition and SDK adapters**: `src/runtime.public.ts` currently composes multiple independent Public entrypoints, while UI/Host modules use the published Chat Client, presentation, conversation-timeline, tool-status and Desktop protocol SDKs. Replacing imports with re-export aliases, role suffix changes or type casts does not remove the actual dependency. Reorganizing the Public entrypoints requires preserving their independent direct consumers and source paths.

No file-role suffix rename, shim, fake shared leaf, local protocol duplication, hidden transitive import or unverified source removal was accepted as score.

## Verification

- `npm --prefix package/chat-workspace run typecheck`: **PASS**, including TypeScript-only source policy.
- `npm --prefix package/chat-workspace/internal/session run typecheck`: **PASS**.
- `npm --prefix package/chat-workspace/internal/event_dispatcher run typecheck`: **PASS**.
- `bun test` on `error-preservation`, `model-response-proof`, `request-retry`, `send-lifecycle-owner` and `terminal-reply-frames`: **36 PASS / 0 FAIL**.
- `node --test scripts/verification/test/chat-workspace-install.test.mjs`: **10 PASS / 0 FAIL**, including the source-pinned separation of native Host adapter and HTTP/SSE transport.
- Fresh global narrow and strict raw semantic multiset checks: **0 NEW** in each.

No standalone `build` script exists at `package/chat-workspace/package.json`. Its `typecheck` command performs `check:source` and `tsc --noEmit`; no production executable was rebuilt in this read-only attempt. Existing broader test-suite failures were previously recorded in the Wave4/Wave5 owner reports and were not represented as passing here.

## Next boundary

Getting additional genuine reductions from this owner requires a deliberate owner/API migration that can update direct consumers and source-path contracts together. The smallest likely targets are the native Host transport separation and the two live/durable history projector interfaces, but neither is safe as an isolated source-only rewrite under the current frozen tests and exact strict zero-new rule. The current code and its pending foreign edits are preserved.
