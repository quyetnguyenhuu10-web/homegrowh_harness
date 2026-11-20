# Wave 5 — Chat Workspace composition owner (worker 10)

## Outcome and attribution

Scope: `package/chat-workspace/**` and this report only. Frozen inputs were `.verify-audit/include-import-only-baseline-20261107-wave4.json` and `.verify-audit/include-import-strict-baseline-20261107-wave4.json`. Read `AGENTS.md`, `CONTRACT.md`, `docs/ENGINEERING_RULES.md`, `docs/ERROR_SCHEMA.md`, the read-only source checker, and prior Wave 4 owner reports.

**No retained source modification and zero additional direct edges removed by this worker.** The current shared-tree direct count includes reductions from *other concurrent owners or earlier workers*. None of those reductions is claimed here. A tentative Presenter type substitution was checked, shown to violate its React consumer type contract, and fully reverted.

| Immutable comparison | Frozen | Current shared snapshot | New signatures |
| --- | ---: | ---: | ---: |
| Narrow root direct include/import | 323 | 261 | 0 |
| Narrow Chat Workspace owner direct | 75 | 69 | 0 |
| Root naming/pair | 26 | 26 | 0 |
| Root parse/resolution blockers | 247 | 234 | 0 |
| Owner parse/resolution blockers | 52 | 51 | 0 |
| Narrow root cycles | 2 | 1 | No new cycle |
| Strict root all diagnostics | 1193 | 1084 | **1 outside owner** |
| Strict Chat Workspace owner | 184 | 176 | **0** |

Narrow direct was compared both by the exact tuple `[rule,file,data.target,data.specifier,data.kind,data.reason]` and by the full `[rule,file,data]` multiset, with zero new signatures by either definition. Naming and blockers were compared with the full diagnostic data. Broad strict used exact `[rule,file,data]`, including indirect findings. The **one new root strict signature**, `SHARED_LEAF_REQUIRES_JUSTIFICATION` in `plugins/native-mcp/src/model_text.shared_leaf.ts`, belongs to an unrelated concurrent owner and was reported to prime; no work in that directory was performed. Existing outstanding diagnostics make the audit script exit 1 even though the narrow exact new count is zero.

## Inspected source boundaries and rejected trial

The owner has production imports of the authoritative Desktop Protocol `error`/`object`/validators, typed Session/error SDKs, Chat Presentation/Conversation Timeline/parse-token/tool-status SDKs, Host state and database owners, and React renderer contracts. An in-memory Babel source reference scan of current direct-edge import declarations, including JSX and TypeScript type references, found no wholly unused import suitable for removal. Changing the direct import specifier of `../protocol.public.js` to external `@hh/desktop-protocol` had already been proven in Wave 4 to create a new source-role violation, so that shortcut was not repeated.

The source-local trial changed `src/ui/presentation.ts` to derive `MutableChatRenderBuffer` from `ReturnType<typeof createBuffer<ChatRenderItem>>` with `ChatRenderItem` from Desktop Protocol, removing its React SDK type import. The existing consumer in `src/ui/runtime.public.tsx:756` failed typecheck (`TS2322`): Desktop's broad tool row `{name:string,payload:Record<string,unknown>}` cannot be assigned to React's discriminated set of tool names and payloads. That represents real renderer contract information, so the original `@hh/chat-ui-react/types` import was **restored exactly**. The final `git diff -- package/chat-workspace/src/ui/presentation.ts` showed no changes. React SDK type authority was preserved instead of papering over the mismatch with casts or copied declarations.

Other candidate edges have externally called APIs and/or source-pinned guards. For example, `new TerminalReplyAssembler(id)`, `createDisplayProjection(owner,document,access)`, `createUiSendOwner(store,onRecover)`, `createUiModelCatalogCache()`, `readConfig({root})` and the Host history/model factories have direct test or plugin clients. Making previously implicit canonical functions mandatory injected arguments would change those contracts. The `display_projection.ts → history.ts` relation shares real Cancel/Retry/Summary row semantics and live/durable ordering; it cannot be removed by duplicating those row factories. `file_lock.ts`, journal/event-buffer, `session_row_ram`, error-contract and attachment ownership keep native error causes, leased state, or byte identity. `host.send.support_public.ts` also has a source-pinned requirement for its direct `@hh/chat-presentation-core` import. Legacy reexports and the UI transport/host adapter have source-pinned plugin or root consumers. No alias-only shim, role rename, duplicated error logic, compiler bypass, test rewrite or workflow relocation was retained.

## Validation and limits

| Check | Actual result |
| --- | --- |
| `npm --prefix package/chat-workspace run typecheck` after revert | **PASS** (source policy and strict TS) |
| `npm --prefix package/chat-workspace/internal/session run typecheck` | **PASS** |
| Focused error, Extension Control, model-proof, Retry and terminal frame tests | **31 PASS / 0 FAIL** (5 files) |
| Additional File Changes, File Undo, Send lifecycle and Session Config tests | **46 PASS / 0 FAIL** (4 files) |
| `node --test scripts/verification/test/presentation-composer-sdk.test.mjs` | **4 PASS / 0 FAIL** |
| `node --test scripts/verification/test/chat-workspace-install.test.mjs` | **10 PASS / 0 FAIL** |
| `npm run verify:quick` | **15 / 16 checks PASS; 28 / 28 guardrail tests PASS** |
| Isolated `node scripts/architecture/check_ownership.mjs` recheck | **PASS**, 7,478 files / 0 violations |
| `git diff --check -- package/chat-workspace` | **PASS** (pre-existing CRLF warnings) |
| Exact owner narrow/strict checks | **0 NEW** |

The root quick verification's single failure was `Ownership / CMake dependencies` with `ENOENT` reading `package/chat-ui-react/.test-artifacts/react-consumer-YrHwbN/ports.ts`. This path is generated under another owner's temporary test area, and it disappeared while the read-only ownership checker traversed the shared dirty tree. The isolated owner check succeeded after the race. No package source or checker was edited to suppress the failure; the **root quick run itself remains 15/16**, not a claimed full pass. No stand-alone `package/chat-workspace` build script exists. The full pre-existing package test suite has known failures and module-load errors documented in the Wave 4 owner reports; it was not claimed as passing here.

**Handoff:** zero verified incremental Wave 5 direct removals attributable to this worker, no retained package source modifications, all 77 chosen package tests and two source guard suites passed. Further reductions across these remaining boundaries require a coordinated contract migration of direct consumers with the corresponding owner, so they were left intact.
