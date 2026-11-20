# Wave4 — worker 2: deep package/chat-workspace cleanup

## Final status / stop condition — 7 November 2026

Assigned source scope: **only** `package/chat-workspace/**`; this report is the sole additional documentation file. The immutable narrow and strict wave4 baselines, registered checker, tests, native protocols, and other workers' files were not edited. The shared working tree was preserved.

**User-mandated aggregate milestone reached; source edits STOPPED.** The last verified whole-repository narrow scan is **424 original direct diagnostics → 323 live**, meaning **101 original findings eliminated**, exceeding the 100 target by one. The full strict scan is **1329 → 1193** and has **zero NEW** exact semantic `[rule,file,data]` signatures, including indirect/source-path diagnostics. The aggregate delta includes other workers' concurrent changes; it is not this worker's individual result.

Within the assigned owner, immutable original direct findings are **92 → 75**. The following **six original findings** are demonstrably removed by this worker's accepted edits, counted by exact file + original specifier + original diagnostic data; remaining owner reductions were already present or belong to concurrent workers. All accepted changes preserve the same actual SDK function objects, interface types, and failure contracts:

1. **Internal Session public error import (1):** `internal/session/src/session.public.ts` now imports `normalize_error` and its `HHError` type from the same existing `@hh/error-contract` statement rather than two redundant statements. This changes no error normalization or native request/session logic. Original direct **3 → 2**.
2. **UI application presentation SDK imports/re-exports (2):** `src/ui/presentation.ts` retains one canonical `@hh/chat-presentation-core` import, re-exporting those very same bound symbols, and one existing `@hh/composer-selection-core` namespace import, exporting its existing selection functions without re-importing the same SDK through independent re-export statements. The exact original SDK implementation/function identities, `selectionCore`, Composer empty-model policy, and row renderer remain. Original direct **5 → 3**.
3. **Workspace wire Public package entry (1):** `src/protocol.public.ts` re-exports the independently published `@hh/desktop-protocol` package entry rather than bypassing its declared export through a relative cross-owner source path. No wrapper implementation or alternate wire parser was created. Original direct **1 → 0**.
4. **HTTP/SSE Server Public wire dependency (1):** `src/server.public.ts` imports `isRequest` and its existing request/event/image/Result types through the same declared `@hh/desktop-protocol` package entry. It still uses the exact exported validator and keeps HTTP/SSE auth, bounded content, error serialization and URL ownership unchanged. Original direct **1 → 0**.
5. **Model registry Public ownership (1):** `src/backend/model_registration.public.ts` takes `error` and `object` directly from the canonical declared `@hh/desktop-protocol` package entry instead of importing another sibling Public orchestration module. It passes those original functions to the same `createOwnedModelRegistry` implementation. Original direct **1 → 0**.

Additional safe deduplication with **zero finding reduction**, not counted: `src/backend/send_outcome.ts` now imports `is_hh_error` and `HHError` in one canonical declaration, preserving its native Send acceptance/failure logic.

**Accounting:** 1 + 2 + 1 + 1 + 1 = **6 newly accepted original direct removals**. The owner-wide 92→75 count (17 gone) is not attributed entirely to this worker. The user-level 101/100 total is the verified shared-worktree result.

## Validation — immutable, full-data comparisons

- Frozen narrow `.verify-audit/include-import-only-baseline-20261107-wave4.json` versus live scanner output, exact semantic multiset **`[rule,file,data]`** including duplicate multiplicity: direct **424 → 323, zero new**; naming/pair **26 → 26, zero new**; parse/resolution blockers **251 → 247, zero new**. Latest include/import cycles: 2 (baseline 3). Audit process exits nonzero because existing debt remains; the independent semantic diff reports no new signatures.
- Frozen full strict `.verify-audit/include-import-strict-baseline-20261107-wave4.json` versus complete source analyzer output, **full** `[rule,file,data]` (not a truncated field list): **1329 → 1193, zero new globally**.
- `npm run typecheck` in `package/chat-workspace`: **PASS**, including package source policy. `npm run typecheck` in `package/chat-workspace/internal/session`: **PASS**.
- Root `npm run verify:quick`: **17/17 checks PASS**, including **37/37** guardrail regression tests.
- Exact source-pinned installer/bridge regression: `node --test scripts/verification/test/chat-workspace-install.test.mjs`: **10/10 PASS**. `src/ui/host_adapter.ts` was never edited, moved, replaced, or aliased in this wave.
- Focused package tests for HTTP/SSE server, error-tree preservation, native extension control and terminal CBOR multipart reply: **19/19 PASS**. `tests/model-response-proof.test.ts` plus `tests/pause-composer.test.tsx`: **11/11 PASS**.
- Focused Chat Workspace UI model-catalog and localhost transport-disconnect tests: **9/9 PASS**.
- `git diff --check -- package/chat-workspace`: **PASS** (Git printed CRLF normalization warnings on already-dirty Windows files, but found no whitespace errors).

## Transparent test limitations / reverted experiments

- One broader package focused run (`host-groups.test.ts` included) was **21 PASS / 1 FAIL**. The failing model-group fixture invokes `createHostModels` with an object in place of its `emit` callback, triggering `TypeError: emit is not a function`. This worker did **not** edit `host.models.support_public.ts`, the fixture, or that runtime signature; no failure is suppressed.
- A cross-owner renderer UI test run including `plugins/chat-workspace/test/ui-contract.test.ts` failed a strict CSS literal expectation for `package/chat-ui-react/src/presentation/navigation/styles.css`, a file owned by prime and untouched here. The other UI transport tests were rerun separately and passed 9/9.
- An attempted replacement of React's precise `ChatRenderItem` and `MutableChatRenderBuffer` types with inferred presentation-core types failed TypeScript structural checks in `src/ui/runtime.public.tsx` and `src/ui/state.ts` (missing buffer subscription and tool-discriminated row fields). The change was **fully reverted**; the canonical React type import remains and is not claimed as removed.
- Two proposed ownership-injection changes to currently mapped Windows source files (`src/ui/runtime.public.tsx` and `src/backend/terminal.ts`) failed to write atomically. The patch tool confirmed all changes rolled back; neither file was modified by this worker. No active process was killed or forced to unlock mapped files.

After reaching **323 remaining direct findings**, no further source edits were attempted. Unresolved owner edges are deliberately left as reported by the read-only audit, rather than introducing role-suffix disguises, helper duplication, indirection, source-pinned path changes, or cross-owner strict regressions.
