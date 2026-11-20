# Wave 7 — UI / plugin safe full-scope sweep

## Ownership and exact acceptance rule

This worker audited `host/desktop/**`, `package/chat-ui-react/**`, `package/chat-workspace/**`, all `plugins/**` (including Chat Workspace CLI/TUI, GitHub, Open File and Codex Gateway), and authored only this report plus the three accepted Chat Workspace plugin files below. The repository has extensive shared, pre-existing dirty edits; their contents and independently owned changes were preserved. The immutable source-role checkpoints remain `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323** direct, **26** C++ role/header/pair, **2** literal cycles, **247** resolution blockers) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1,193** strict diagnostics).

Comparison treats the full `[rule, file, data]` as a counted multiset, disregarding only moving line/column locations. This includes naming, resolution and cycle records in the narrow gate and **all** diagnostics (including indirect) in the broad strict gate. Source filenames, roles, baseline fixtures, checker code, existing tests and assertions were not changed to affect the score.

## Accepted real boundary correction — 1 original direct edge removed

The browser-only preview in `plugins/chat-workspace/src/production_web/bridge.ts` imported **types only** (`Bootstrap`, `DesktopBridge`, `ChatRenderItem` and related data contracts) directly from the implementation path `package/desktop_protocol/src/protocol.public.js`. Those types are authored in `protocol.contract.ts` and published through `@hh/desktop-protocol/types`; the preview did not use any runtime function, constant or validation implementation from `protocol.public.ts`.

The preview now imports from the **published, declaration-only** `@hh/desktop-protocol/types` subpath. `plugins/chat-workspace/package.json` explicitly declares its `file:../../package/desktop_protocol` dependency, and `plugins/chat-workspace/bun.lock` was updated with `bun install --lockfile-only`. This is a real public contract migration with no alternate private source path, shadow facade, hidden runtime indirection, copied declaration or new protocol implementation. The import disappears at transpilation; no change to Desktop UI, standalone build entry, Session/transport/permissions, error handling, CSS/scroll/spinner or React implementation.

**Exact cluster checkpoint:** full narrow **255 → 254**, zero new `[rule,file,full data]` records; full broad strict **1,096 → 1,080**, zero new records. The cluster removes precisely one original `SOURCE_ROLE_BOUNDARY` (preview bridge → Desktop Protocol implementation). The other strict reductions in the concurrently edited shared worktree are **not** attributed to this worker.

Verification for the retained change:

- `npm --prefix plugins/chat-workspace run typecheck`: **PASS**.
- `npm --prefix plugins/chat-workspace run build`: **PASS**, compiling Desktop Protocol, File Explorer Icons, React UI SDK, and the standalone demo renderer.
- `npm run verify:quick`: **16/16 PASS**, 28/28 regression guardrail assertions PASS.
- `git diff --check` on the three accepted files: **PASS**.

## Full owner inventory, remaining direct source-role diagnostics

The final compared narrow snapshot has **254** literal direct findings globally, distributed as follows (the owner names below use filename prefix, including nested owners):

| Assigned owner | Direct remaining | Major dependency constraints |
| --- | ---: | --- |
| `package/chat-workspace/**` | **69** | Protocol/error and native lock ownership; direct Session/Host and UI presentation SDK contracts; source-pinned factories for history, terminal, retries and persistent state |
| `plugins/chat-workspace/**` | **37** | CLI runtime 19, Solid TUI 15, plugin build/preview/protocol 3; source-pinned adapter facades, resident worker/lifetime and Public UI composition |
| `package/chat-ui-react/**` | **20** | React Public component composition, source-pinned legacy public exports, Shared Leaf dependencies, published SDK package and type identity |
| `host/desktop/**` | **16** | Direct isolated browser fixtures for Workspace tabs/notifications, Desktop process/preload entry, canonical plugin loader and error/protocol contracts |
| `plugins/github/**` | **13** | Git tree/diff Public composition, two genuine notification consumers, source-pinned standalone and embedded panel boot, published file icon/language sources |
| `plugins/open-file/**` | **4** | Source-pinned panel runtime, lazy file icon and HTTP delivery, Host plugin-language owner |
| `plugins/codex_gateway/**` | **2** | Independent embedded browser boot and the published plugin-language runtime |
| Other plugin directories | **0** | No outstanding literal direct findings at this checkpoint |
| Outside this assignment | **93** | Native and other package/library owners managed by prime |

The naming/header/pair gate reports **26**, all C++ findings outside this UI/plugin assignment; there remains **1** literal dependency cycle globally. Existing SDK public-export/identity declarations and Shared Leaf justification findings remain strict-visible, including `PUBLIC_EXPORT_PRIVATE_ROLE`, `PUBLIC_EXPORT_SOURCE_IDENTITY`, and `SHARED_LEAF_REQUIRES_JUSTIFICATION`. Changing exported identities or suffixes to reduce these would endanger packed consumers and authored ownership.

## Known blockers, including strict regressions outside this edit

The frozen global baseline comparison at the final sweep snapshot is **323 → 254 direct**, **1,193 → 1,066 strict**, **26** header/pair, **247** narrow parser/resolution blockers and **1** cycle. There are **14 new narrow resolution records** and **18 new broad strict records**, all rooted at `plugins/codex_gateway/src/backend/resets.mts`, its generated `resets.mjs`, `resets.worker.mts/.mjs` and callers `gateway.mts/.mjs` and `setup-panel.mts/.mjs`. These were already present **before** the accepted preview type-import cluster. They represent the build's generated JavaScript living next to authored TypeScript and tests/runtime that **explicitly import the generated `.mjs` files by path**. Removing or moving those files would break existing source-pinned tests and Node workers; retaining both causes ambiguous source targets, unresolved error-contract runtime references and `JS_IN_TYPESCRIPT_SOURCE`. The pipeline needs an explicit source/build/test output-location migration to resolve this without hiding architecture findings. **Do not claim frozen global zero-new acceptance** for the shared worktree.

Earlier attempted UI/CLI improvements remained blocked by Windows mapped-source write failures (`plugins/chat-workspace/scripts/build.ts`, its `package.json` during that attempt and the TUI terminal buffer compatibility source), while broader Host workspace notification/tab factory injection requires migrating independently bundled direct-constructor fixtures. Runtime buffer, event and active Session owners are source-pinned; changing constructor semantics or keeping an alias to game the checker was rejected. Moving `package/chat-workspace` error/object factories or the React tool renderer across source owners would duplicate canonical policy or create new strict indirect paths. These candidates remain unchanged.

No implementation is deleted, moved or re-labelled in this sweep. Existing dirty user edits, standalone entrypoints, independent ChatUI SDK package, terminal leases and six-field error transport are preserved.

## Verification across the audited assignment

All **seven owner typechecks PASS**: Host Desktop, Chat UI React, package Chat Workspace, Chat Workspace plugin, GitHub plugin, Open File plugin, and Codex Gateway plugin.

- GitHub error-banner/overview contract focused Bun tests: **4/4 PASS**.
- Open File embedded contract/plugin/retry style focused Bun tests: **6/6 PASS**.
- Codex Gateway browser boundaries/connect-panel Node tests: **28/28 PASS**.
- Chat Workspace preview/react-peers focused test group: **4 PASS, 1 FAIL**. The failing preview assertion compares Todo and approval DOM order (`Expected: >4971, Received:3993`); the accepted import is type-only and cannot affect runtime order. Existing UI layout was not changed to alter the test.
- React SDK standalone `npm --prefix package/chat-ui-react test`: **14/14 PASS**, including packed install, Node and browser consumers, SDK exports, source closure, React identity and renderer/layout contracts. The full run took approximately 209 seconds, of which the packed consumer test accounted for nearly all.

The code change attributable to this worker reduces **one original direct finding**. All remaining diagnosed ownership moves with source-pinned or lifecycle obligations were kept visible as debt, without introducing new exact diagnostics in the accepted cluster.
