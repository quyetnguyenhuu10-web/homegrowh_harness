# Wave 4 — `package/chat-workspace/**` (worker 6)

**Disposition: four independently validated direct source-role findings eliminated, five strict findings eliminated, ZERO new owner/root narrow and strict signatures at the final audited checkpoint.** Did **not** reach the preferred 20–35 reductions in this owner. Several tempting one-line changes proved unsafe under true source-role gates or *existing source-pinned regression tests*; those were reverted. No checker/test/baseline change or fabricated alias was retained.

## Scope and immutable checks

- Authorized only `package/chat-workspace/**` and this report. Read `docs/ENGINEERING_RULES.md`, `docs/include-import-cleanup/wave3_results_package_chat_workspace.md`, and the read-only `.verify-audit/run-include-import-only.mjs` first.
- Frozen narrow `.verify-audit/include-import-only-baseline-20261107-wave4.json`: **323 direct / 26 naming-pair / 2 cycles / 247 parse-resolution blockers** repository-wide; `package/chat-workspace/**` owner **75 direct / 0 naming-pair / 52 blocker**.
- Frozen broad `.verify-audit/include-import-strict-baseline-20261107-wave4.json`: **1193** repository strict findings, **184** owner strict findings.
- Narrow compared **exact multisets** `[rule,file,data.target,data.specifier,data.kind,data.reason]` after each accepted group; broad strict compared **full diagnostic** `[rule,file,data]` including indirect chains. An equivalent count with a new signature was not accepted. Checked full root as well as owner, and independently checked naming, parser/resolution and cycles.

| Final exact gate | Frozen | Final shared-tree snapshot | New vs frozen |
| --- | ---: | ---: | ---: |
| Owner **direct** | **75** | **71** | **0** |
| Owner **strict** | **184** | **179** | **0** |
| Owner naming-pair | **0** | **0** | **0** |
| Owner parser/resolution blockers | **52** | **51** | **0** |
| Root direct | **323** | **311** | **0** |
| Root strict | **1193** | **1170** | **0** |
| Root naming-pair | **26** | **26** | **0** |
| Root parser/resolution blockers | **247** | **243** | **0** |
| Root narrow cycles | **2** | **2** | No new cycle |

Only **4 of 12** root direct reductions and **5 of 23** root strict reductions can be attributed to this worker; other workers were active on disjoint scopes. Earlier in the work other agents temporarily introduced strict `CPP_UNDECLARED_SOURCE_REFERENCE` in `package/sessions_v2/**`. They were outside this owner, were reported to prime without edits, and were no longer NEW in the **final** whole-repository frozen strict multiset check. No C++ lexical/call inference was included in the narrow direct count.

## Accepted real source-ownership groups

### A. Canonical Desktop `ChatInput` type, without React implementation dependency (**−1 direct**)

**Path:** `src/ui/runtime.public.tsx`.

The Public Desktop UI runtime had separately imported `ChatInput` from `@hh/chat-ui-react/types` (a React SDK leaf) even though it already imported the matching Desktop Protocol type definitions. Verified the two contracts have the same send ID/text/items/images/MCP/conversation shape, then removed the React type-only import and sourced `ChatInput` through the **already existing** canonical Desktop Protocol import. Nothing about runtime form state, scroll, permissions, visible UI, send IDs or React SDK exports was changed.

**Removed exact signature:** `SOURCE_ROLE_BOUNDARY`, `src/ui/runtime.public.tsx → package/chat-ui-react/src/presentation/chat_container/types.ts` via `@hh/chat-ui-react/types`. No new dependency or changed source lookup.

### B. Host Public supplies canonical HHError runtime operations to Send support (**−1 direct**)

**Paths:** `src/backend/host.send.support_public.ts`, `src/backend/host.public.ts`.

The Send support module previously imported `normalize_error`, `is_hh_error` and `HHError` directly from `@hh/error-contract`. Its **owning Host Public** already imported and used these exact canonical functions. Extended the *existing* Send `deps.protocol` port with `normalizeError` and `isError` and had Host Public pass **the original functions** alongside `error`, `object`, and `filesystemModes` during `createHostSend(...)`. Send aliases the supplied methods to its existing local names, with all error observation points and event order unchanged. For types, reuses `ProtocolError as HHError` from the already imported `@hh/desktop-protocol/types`, explicitly the same recursive **six-field** wire error contract (`source,operation,type,message,data,causes`). Did not implement a second normalizer or relax error validation.

**Removed exact signature:** `SOURCE_ROLE_BOUNDARY`, `src/backend/host.send.support_public.ts → package/error_contract/error.d.mts` (`@hh/error-contract`). A corresponding old `RUNTIME_SOURCE_NOT_PROVEN` blocker also disappeared; new blockers zero. **Original SDK `@hh/chat-presentation-core` import stays intact** (see rejected trial below).

### C. Real terminal Message Hub composition at Host Public (**−1 direct**)

**Paths:** `src/backend/terminal.ts`, `src/backend/host.public.ts`.

The terminal leaf directly imported the native Message Hub private process implementation from `lib/message_hub/ts/hub-channel.ts`. Moved selection of the **same** `HubChannel.connect` function into Host Public, which imports the published `@hh/message-hub/channel` API; passed this function to **both real `terminal_shutdown` call sites** through an explicit typed mailbox connection port. The terminal leaf now receives `connectHub(endpoint, executable)` and continues *unchanged* CBOR command serialization, registered reply-address ownership, ACK acceptance, request correlation, timeout, and `finally` close handling. There is no duplicate client, hidden singleton, Message Hub SDK change or terminal ID rewrite.

**Removed exact signature:** `SOURCE_ROLE_BOUNDARY`, `src/backend/terminal.ts → lib/message_hub/ts/hub-channel.ts`. **Additional runnable check** with in-memory Hub mock verified: command CBOR fields, native reply address, one accepted ACK followed by data, correlated `request_id`, original result and `close()` exactly once — **PASS**. Existing `tests/terminal-reply-frames.test.ts` passed all 3 cases (small/large/wrong request frames).

### D. Active-model file leaf receives canonical Desktop record/error operations (**−1 direct**)

**Paths:** `src/backend/active_model.ts`, `src/backend/host.models.support_public.ts`.

The data-only model selection leaf had imported the whole Desktop `protocol.public` for `object`, `error` and model types. The **existing Host model support**, sole production caller, already imported the original functions and was already responsible for authoritative catalog validation/revision and ordered writes. Added a small operation port `{error,object}` supplied on all its real paths: default catalog selection, saved selection validation, persisted read, atomic write. The leaf's type bounds now state only actual fields used (`model_id`, optional `reasoning_effort`, model `reasoning_efforts`), rather than importing the full Desktop Public model contract. Canonical `normalize_error` and its **actual HHError type** remain from the original error-contract dependency, avoiding cloned nested cause handling. Original filename (`model_active.json`), `wx` temporary write, `rename`/cleanup, and selection rules unchanged. TS compiler verifies all Host calls against these ports.

**Removed exact signature:** `SOURCE_ROLE_BOUNDARY`, `src/backend/active_model.ts → src/protocol.public.ts`. Did not remove its separate canonical `@hh/error-contract` dependency, which still validates recursive causes.

## Reverted unsafe trials (no retained source debt hiding)

1. **Terminal leaf → published Message Hub Public directly:** one-line replacement of raw `hub-channel.ts` import with `@hh/message-hub/channel` did typecheck but introduced a NEW **leaf → Public `SOURCE_ROLE_BOUNDARY`** (both narrow and strict). Restored the exact raw import before implementing group C's genuine Host-owned port inversion. At one point `apply_patch` was blocked by a Windows user-mapped section; used an exact-string guarded, ordinary source write once the path was writable. No process killed, changed permission or foreign file overwritten. Trial itself not accepted.
2. **Remove Send's Chat Presentation Core type import by manually spelling SDK handle types:** initial local structural ports compiled, and 52/52 then 67/67 focused tests passed, while narrow/strict appeared clean. However, `npm run verify:quick` detected a **real source-pinned regression** in `scripts/verification/test/presentation-composer-sdk.test.mjs` requiring a direct `@hh/chat-presentation-core` source import from `host.send.support_public.ts` to prove proper composition. **Reverted the whole local Image/Retry type shadowing** and restored original `import type { ImageGenerationHandle, RetryHandle, ImageGenerationRow, RetryRow } from "@hh/chat-presentation-core"`. Retained independent group B normalizer port; no fake no-op imports, comment matches, hidden transitive dependencies or test edits. The direct guardrail recheck passed **4/4**, and subsequent full root quick verification passed **17/17** including **28/28 guardrail tests**.
3. **Active-model operation port intermediate typecheck** initially failed because an `error():unknown` contract could not be spread to preserve `causes` and a guarded write missed the `modelWire` declaration. Corrected to use the **existing** imported canonical `HHError` type and passed `modelWire` from the proper model support constructor. After ordinary source-file lock release, `npm run typecheck` passed. Intermediate failed attempts are not counted; the final group D is consistent and tested.

No changes whatsoever to `plugins/chat-workspace/**`, the legacy User Interface scroll or typography, SDK implementations, native C++, Linux, tests, rule checkers, frozen baselines, production dependencies or provider-visible tool definitions.

## Builds, focused and full tests

| Validation | Factual result |
| --- | --- |
| `npm run typecheck` (`package/chat-workspace`) | **PASS**; includes source-policy check and strict TS compilation |
| `npm --prefix internal/session run build` | **PASS** |
| `npm --prefix internal/event_dispatcher run build` | **PASS** |
| Package root `npm run build` | Not configured; **not claimed** (native `internal/*` TS builds above are real) |
| Eight focused package test files (`request-retry`, `model-response-proof`, `file-changes-execute`, `file-undo`, `terminal-reply-frames`, `server`, `error-preservation`, `extension_control`) | **67 / 67 PASS**, rerun after restoring source-pinned Chat Presentation Core import |
| In-memory terminal Hub port command/reply smoke | **PASS** CBOR/ACK/correlation/cleanup without actual native process; no claim of live Hub session |
| `node --test scripts/verification/test/presentation-composer-sdk.test.mjs` | **4 / 4 PASS** after explicit revert of SDK type import trial |
| Root `npm run verify:quick` | **17 / 17 PASS**, includes all **28 / 28 guardrail tests**, source, CMake/ownership, secret scan and lint |
| `npm test` (`package/chat-workspace`) | **137 PASS / 16 FAIL / 7 module-load errors** across 153 tests and 39 files, as run in the shared dirty worktree; *not* represented as full pass |
| `npm --prefix plugins/chat-workspace/cli/runtime run typecheck` (read-only cross-check, no plugin source edits) | **FAIL** in foreign TUI `buffers.public.ts:7`: `RenderBuffer<ChatRenderItem>` is incompatible with `MutableChatRenderBuffer` because SDK `splice` mutations are absent from Desktop `ChatRenderBufferMutation`. This mismatch involves code outside this owner, independent of the six edited files. Not modified. |
| `git diff --check -- package/chat-workspace` | **PASS** (Git only warned about unrelated existing CRLF normalization) |

**Known pre-existing/foreign full-suite failure classes** shown by actual output: tests referencing now-relocated `src/presentation/chat_container` files (seven module-load errors), display-terminal batch `commandId` projection mismatch, `host-groups.test.ts` calling `createHostModels` with a `UiState` object in the fourth argument even though the existing four-parameter signature expects `emit(event)` there, intervention display row fields (`sendId` and `timestampMs`), pause correlated-native-proof fixture timeouts, tool-status UI ownership fixture expects `cancel,summary` whereas actual DSL also declares `retry`, and a TypeScript Node database-worker process timeout under `spawnSync`. Test expectation/entrypoint changes were expressly out of scope. Original Wave3 package results had similar **135 pass / 16 fail / 7 errors**; do not infer that every passing or failing count change is attributable to this worker in a concurrent dirty worktree.

## BLOCKED_RISK and accepted exact paths

**Accepted source paths (6, no other owner files):**

- `src/ui/runtime.public.tsx` — real Desktop Protocol type ownership
- `src/backend/host.send.support_public.ts` — Host-provided canonical error ops; retained direct SDK presentation import
- `src/backend/host.public.ts` — error port composition and Hub connector composition at Public
- `src/backend/terminal.ts` — independent typed mailbox port instead of private Message Hub implementation
- `src/backend/active_model.ts` — data-only selection leaf with caller-owned validation ports
- `src/backend/host.models.support_public.ts` — canonical catalog/error port assembly

**Unsafe remaining frozen direct clusters** include: nested `internal/session` error-contract and Public→Public export identities; event dispatcher journal and event queue preserving serialized errors/queue identity; `src/backend/access` and `catalog` locking/ownership via native file locks and manager-Conversation Public; `history` and `display_projection` true per-event shared lifecycle, parser and SQLite replay; `image_assets → attachment_store` content-hash/privacy/cleanup ownership; Timeline/parse-token SDK facade entrypoints source-pinned by external UI tests; `src/ui/transport → host_adapter`, where root installer source tests require original host adapter and transport source text; legacy source reexports (`mcp_prompt`, `history_readiness`, `resync_controller`, `composer_availability`) that external plugin tests directly import; `src/ui/state → presentation` and live React UI SDK controls outside the safe no-scroll/no-typography scope; and `runtime.public.ts` genuine high-level Public app composition. Mass role renaming, alias wrappers, copying codec/factories, source-test changes or hiding dependencies behind transitive facades would not meet the user request.

**Final handoff to prime:** count exactly **4 genuine direct findings** from this worker toward the requested **further 100**, with 0 NEW exact narrow or broad strict signatures and all 17 quick guards passing. The preferred per-worker target was deliberately not manufactured; remaining work must be handled by owners with stable source/tests/SDK contracts or a separately authorized architectural redesign.
