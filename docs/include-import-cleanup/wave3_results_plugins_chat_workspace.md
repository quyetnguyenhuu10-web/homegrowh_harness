# Wave 3 — plugins/chat-workspace literal include/import owner

**Worker 6 result: four confirmed direct boundary findings removed across three independently testable source clusters.** Scoped source owner: `plugins/chat-workspace/**`. The immutable include/import-only baseline is `.verify-audit/include-import-only-baseline-20261107-wave3.json`, and the immutable broad crosscheck is `.verify-audit/include-import-strict-baseline-20261107-wave3.json`. Existing CLI and TUI executable/import paths, Session/DB/cache, Event Hub receipts, cancellation/terminal close, native Windows path discovery and six-field HHError semantics remain intact.

The requested target of 20–30 direct owner removals was **not achieved**. The safe retained reduction is **77 → 73 owner direct diagnostics (−4)**, with **zero new exact owner direct, pairing, blocker or broad strict diagnostics**. Full source-root numbers are changing concurrently under other owners; see the cross-owner caveat below. This report counts individual removed diagnostics, not edited lines or combined imports.

## Retained changes and root ownership rationale

### 1. Host Session runner transport depends on an actual Hub capability port (−1 direct)

- `cli/runtime/src/package/session-runner.contract.ts`: added a declaration-only `RunnerHubTransport` port. It states precisely the existing Hub methods and received packet fields the Session worker transport consumes: `endpoint`, `executable`, `register`, `send`, `receive` and native delivery status/receipt data. This is a structural capability contract, not a copy of the message transport implementation.
- `cli/runtime/src/package/session-runner.hub-transport.ts`: removed its concrete import of the local `hub-channel.ts` implementation; `createHubRunnerWorker()` now accepts the `RunnerHubTransport` shape from the already imported Session runner contract. The original owning Public entry `session-runner.public.ts` still passes the real connected Hub object. Worker creation, worker environment, per-run IDs, mailbox addresses, receipt ordering, normalized HHError, cancellation and transport-failure behavior are unchanged.

The removed diagnostic was `SOURCE_ROLE_BOUNDARY` at `session-runner.hub-transport.ts` → `hub-channel.ts`. CLI typecheck and worker correlation tests pass; the native integration test remains explicitly skipped by its test harness.

### 2. TUI package Public export delegates to the existing renderer Public owner (−1 direct)

- `cli/tui/src/tool_renderer.public.tsx`: its existing cancel render import now also imports and re-exports the very same `cancelStatusText` function; the `CancelRenderPayload` type is exported from its existing declaration-only `tools/cancel/types.ts`. No renderer algorithm, JSX hook, validation or selection behavior changed.
- `cli/tui/src/index.ts`: publicly re-exports `cancelStatusText` and its type from the already exported `tool_renderer.public.tsx` instead of traversing the old private `tools/cancel/index.tsx` compatibility hop. The old `tools/cancel/index.tsx` source path and the actual `render_cancel.tsx` implementation remain present and importable.

The removed diagnostic was `SOURCE_ROLE_BOUNDARY` at TUI `src/index.ts` → `tools/cancel/index.tsx`. The broad strict checker also removes indirect reachability associated with the public wrapper. TUI typecheck and complete UI runner pass.

### 3. Host executable uses canonical shared utilities for runtime discovery and diagnostics (−2 direct)

- `cli/runtime/src/main.tsx`: the `installedRuntimeConfig` import now points directly to the pre-existing authoritative `lib/runtime-install.shared_leaf.ts` implementation. The original `lib/runtime-install.ts` compatibility path remains in place for its other callers, and Bun confirmed both import paths return the **same function object**. Windows `HH_EXECUTABLE_DIR` / installed binary lookup, executable resolution and launch order are unchanged.
- `cli/runtime/src/package/format-error.shared_leaf.ts` (**new**): moved the complete original 27-line `formatHostError(error: unknown)` serializer from `format-error.ts` without modifying its actual logic. It is a self-contained, failure-safe diagnostic primitive already used by independent Host executable and Chat orchestrator components. It handles BigInt, `Error`, nested native HHError data, circular values and final fallback without throwing. Added explicit shared-leaf rationale and rejected alternatives.
- `cli/runtime/src/package/format-error.ts`: retains the existing public import path, now re-exporting that same shared function object from one canonical implementation. `main.tsx` imports the actual shared primitive. A Bun identity smoke test verified the old and canonical error formatter functions are **reference-equal**; the original error schema tests passed unchanged.

The two removed diagnostics were `SOURCE_ROLE_BOUNDARY` at `main.tsx` → `lib/runtime-install.ts` and `main.tsx` → `package/format-error.ts`. These changes retain native child startup and native error metadata; the `main.tsx` path and its startup/termination source-inspection checks remain unchanged.

## Frozen baseline checks and exact remaining owner counts

The narrow audit was run with:

```powershell
node .verify-audit/run-include-import-only.mjs
```

The direct diagnostic multiset uses `[rule,file,data.target,data.specifier,data.kind,data.reason]`, preserving duplicate multiplicity; pairing/naming and parse/resolution blockers use the same comparison. The broad strict diagnostic multiset uses the complete `rule`, `file` and `data` fields, rather than a count-only check.

| Narrow category | Frozen whole baseline | Current whole (concurrent) | Frozen owner | Final owner | New owner diagnostics |
|---|---:|---:|---:|---:|---:|
| Direct import/include | 524 | 495 | 77 | **73** | **0** |
| Naming and header pairing | 47 | 26 | 0 | **0** | **0** |
| Resolution/parse blockers | 252 | 252 | 32 | **32** | **0** |
| Literal dependency cycles | 3 | 3 | — | — | **0** |

The broad strict audit was run with:

```powershell
node scripts/architecture/check_source_boundaries.mjs --language all --format json --max-diagnostics 0
```

| Strict category | Frozen whole baseline | Observed whole (concurrent) | Frozen owner | Final owner | New owner diagnostics |
|---|---:|---:|---:|---:|---:|
| All strict diagnostics | 1,469 | 1,408 | 135 | **130** | **0** |

**Cross-owner concurrency caveat:** these whole-repository values are snapshots from a shared dirty worktree, not attributed entirely to this worker. The latest exact comparison found **one new narrow diagnostic outside this owner** at `package/chat-workspace/src/backend/host.public.ts` → `lib/message_hub/ts/hub-channel.ts`, and **two new strict diagnostics outside this owner** (that same import and an ambiguous C++ `run_platform` symbol at `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp`). Prime was notified. Neither path is owned or edited by this worker; all four removed findings are within this worker's allowed source scope.

## Verification performed

| Command / test | Observed result |
|---|---|
| `bun run typecheck` in `cli/runtime` | **PASS** |
| `bun x tsc --noEmit -p tsconfig.production.json` in `cli/runtime` | **PASS** |
| `bun run test` in `cli/runtime` (full direct package runner including host_support tests) | **127 pass, 11 skip, 0 fail**, 627 assertions |
| `bun x tsc --noEmit -p tsconfig.json` in `cli/tui` | **PASS** |
| `bun test --preload @opentui/solid/preload test` in `cli/tui` (full correct test runner; package's `bun run test` historically misses `test`) | **78 pass, 1 skip, 0 fail**, 430 assertions |
| CLI focused `format-error`, error schema, TUI child exit and CLI argument regression after shared serialization change | **16 pass, 0 fail**, 56 assertions |
| `bun build src/main.tsx --target=bun --packages external --outdir .worker6-validation` | **PASS**, bundled CLI entry; validation artifact removed |
| `bun build src/host_cli_runtime.tsx --target=bun --packages external --outdir .worker6-validation` | **PASS**, bundled TUI entry; validation artifact removed |
| `npm run verify:quick` from repository root | **17/17 PASS**, 37/37 guardrail tests, including root SDK composer and native file-lock policies |
| Bun identity smoke (`formatHostError` and `installedRuntimeConfig`, old vs canonical paths) | **PASS**, both pairs reference-equal |
| `git diff --check` on edited tracked source | **PASS** |

The full CLI/TUI suites passed before the final shared-formatter/lookup import group, whose affected source was then separately typechecked and exercised by all 16 focused CLI tests, including real child-process exit/error handling. The CLI entry was **rebundled successfully after the final edit**, and the build artifact was removed. Root `verify:quick` was also **rerun after the final source edits and passed 17/17**. OpenTUI emits its existing `Possible EventTarget memory leak detected` test warning while tests still pass; no test or configuration was suppressed.

The 11 CLI and one TUI integration skips are native/Hub scenarios intentionally skipped by the installed test harness. No Windows production or Linux platform integration was falsely claimed. Linux-only source was untouched.

## Reverted / rejected trials and BLOCKED_RISK

**Reverted source trials: none.** All kept changes reduced exact direct diagnostics and passed relevant validation. The substantive candidates below were inspected but **not implemented**, because they would introduce an exact new diagnostic or change a validated native/TUI contract. No checker, baseline, verification expectation, test script, generated distribution, other owner source or old import path was edited or removed.

- **Host launcher: 13 remaining direct edges.** `cli/runtime/src/main.tsx` is the fixed `job_owner.exe`/Bun process entry; source guards require `spawn(process.execPath, ...)`, TUI Hub environment addresses and cleanup ordering inside that original file. Moving its native composition to an invented `.public.ts` wrapper would leave a new leaf → Public edge from `main.tsx`, and may alter the timing of credential clearing, Session/DB preparation, Hub publisher activation, Ctrl+C cleanup or TUI exit reporting. The stable launch path must not be renamed merely to satisfy a source-role check.
- **TUI public UI lifecycle and compatibility: 30 remaining direct edges.** `chat_container/container.public.tsx`, `host_cli_runtime.tsx`, chat composer/menu/scroll and legacy `tools/*/index.tsx` import paths are connected to actual OpenTUI hooks, typed rendering, model selection and native Hub receipts. Legacy source paths are imported by existing direct test files. Root SDK guardrails require `chat_container/composer_choices.ts` and `composer_validation.ts` with their original `@hh/composer-selection-core` policy `allowEmptyModels:false`; moving or copying selection code has previously broken them. Full TUI tests now pass unchanged.
- **Native lock, access and Session execution: 37 remaining CLI direct edges.** `lib/file-lock-api.ts` uses the external native lock client; `conversation-api.ts` and `session-access-lease.ts` must preserve that same exclusive handle/rollback sequence. `session-config-api.ts` resolves the real context prompt and trusted COS endpoint; `session-runner-local.ts`, `session-runner-worker.ts` and `terminal-bridge.ts` own actual native Session, worker startup and Message Hub connection instances. `database-api.ts` supports both an injected shared Hub and a standalone owned-Hub fallback, so simply deleting the foreign `HubChannel` implementation dependency would break the published API. `plugin-hub-client.ts` uses real foreign wire protocol constants. No duplicate algorithms, new facades or import-statement merging were used to reduce counts.
- **Other scripts/demo Public contracts: 6 direct edges.** `scripts/build.ts`, `dev.ts`, `typography.ts`, `src/production_web/bridge.ts`, and `src/protocol.ts` include stable build entrypoints, schema and preview-only types. The Desktop preview bridge references `Bootstrap`, `DesktopBridge`, `HostEvent` and `Result` types actually defined in external `protocol.public.ts`, so a bare redirection to `protocol.contract.ts` is not a valid replacement. No active UI, scroll or typography source was modified.
- **32 owner parse/resolution blockers** remain unchanged from baseline. Their native worker/dist provenance and packages are outside a safe literal import repair without coordinated owner changes.

**Source files retained as this worker's changes** (relative to `plugins/chat-workspace/`):

1. `cli/runtime/src/package/session-runner.contract.ts` (existing untracked owner contract extended)
2. `cli/runtime/src/package/session-runner.hub-transport.ts`
3. `cli/tui/src/tool_renderer.public.tsx`
4. `cli/tui/src/index.ts`
5. `cli/runtime/src/main.tsx`
6. `cli/runtime/src/package/format-error.ts`
7. `cli/runtime/src/package/format-error.shared_leaf.ts` (new canonical primitive)

No changes were staged, and no foreign owner files or immutable baselines were modified by this worker.
