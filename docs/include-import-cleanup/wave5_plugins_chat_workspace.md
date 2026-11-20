# Wave 5 — plugins/chat-workspace source-role reduction

## Scope and baseline

- Source owner: `plugins/chat-workspace/**` only; this report is the only other owned file.
- Immutable narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json`, **323** literal direct diagnostics globally, **43** in this plugin.
- Immutable strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json`, **1,193** diagnostics globally, **95** in this plugin.
- A source-role diagnostic is counted by its original `[rule,file,data.target,data.specifier,data.kind,data.reason]` signature; broader strict regression uses the exact `[rule,file,full data]` multiset with duplicate multiplicities.

## Accepted change — 1 direct source dependency removed in this worker

The actual native Message Hub construction is now owned by existing `cli/runtime/src/package/chat-orchestrator.public.ts` through `createHostMessageHub(runtimePath)`. The Public function performs the same TOML validation, derives the identical runtime executable path and per-Host random endpoint, and acquires the same `HubChannel.own(...)`. `cli/runtime/src/package/chat-orchestrator.ts` keeps the stable existing entry by re-exporting the added function. The Host executable `cli/runtime/src/main.tsx` calls it and retains the original TUI child creation, readiness/exit classification, stderr capture, cancellation signals, shutdown sequence and `hub.close()` ownership.

The Public owner already depended on the HubChannel leaf for the remaining Host service composition; its type import became a runtime import without creating a new role boundary. The former `main.tsx → package/hub-channel.ts` leaf-to-leaf import has been removed. No independent Session/lease/terminal/DB policy, error contract or persistent state was copied.

## Verification checkpoint

| Gate | Result |
| --- | --- |
| Narrow literal direct, full repo | Frozen **323 → 260**, **zero new** original-signature diagnostics |
| Narrow literal direct, this plugin | Frozen **43 → 38**; **one** removed by this worker, four removed before this worker's edits |
| Strict source gate, full repo | Frozen **1,193 → 1,082**, **zero new** exact semantic diagnostic signatures |
| Strict source gate, this plugin | Frozen **95 → 89**, **zero new**; other reductions were already present before this worker |
| `npm run verify:quick` | **16/16 PASS** (guardrail regressions **28/28 PASS**) |
| CLI runtime focused Bun tests | **38 PASS, 0 FAIL** across six orchestration, native lease, boundary and TUI child-exit tests |
| `git diff --check` (changed CLI files) | **PASS** |

`bun x tsc --noEmit --project plugins/chat-workspace/cli/runtime/tsconfig.json` still **FAILS** on the previously observed incompatible `splice` member of the TUI `RenderMutation<ChatRenderItem>` union versus `MutableChatRenderBuffer`/`ChatRenderBufferMutation`. This worker did not alter the TUI buffer or presentation SDK. The standalone `production-web-todo-preview.test.tsx` also has the preexisting duplicate-React `useSyncExternalStore` hook failure (two passes, one failure); the attempted preview source change was reverted.

## Fully reverted experiments and remaining blockers

- A genuine two-consumer React peer resolver extraction from `scripts/react-peers.ts` into `react-peers.shared_leaf.ts` removed a direct build script import but introduced **two new strict diagnostics** (`UNDECLARED_EXTERNAL_IMPORT` for `bun`, `TS_OPAQUE_MODULE_LOADER` for the existing `createRequire` resolver). It was fully reverted, restoring the original `react-peers.ts`, `build.ts` and `build-desktop.ts` imports; excluded from the score. Its focused React-peer tests passed 2/2 before reversal.
- The browser preview's type-only `protocol.public.ts` import was trialed against the canonical declaration-only `protocol.contract.ts`. Although the types exist there, the strict owner gate correctly raised a **new cross-owner source-path bypass**. Reverted and excluded.
- Remaining **38** plugin direct diagnostics include source-pinned compatibility facades, Session worker/lease/Watchdog entry paths, cross-owner library Hub channels, TUI Public-to-Public component orchestration, and build/preview packaging paths. A simple import retarget to an implementation's contract or another Public module changes the diagnostic identity and fails the immutable strict no-new gate. Larger relocation would need coordinated caller and original-path support rather than a new alias shim or duplicated implementation.

No checker, frozen baseline, test assertion or unrelated owner source was edited. The broader requested reduction to **at most 223** direct diagnostics has not yet been met; this worker contributes exactly **one** accepted literal direct removal.
