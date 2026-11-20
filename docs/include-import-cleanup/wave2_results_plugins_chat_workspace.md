# Wave 2 — plugins/chat-workspace owner (worker 5)

## Result

Accepted **three independent direct-dependency ownership corrections** across four existing source files. Owner direct diagnostics **80 → 77** (CLI runtime **42 → 40**; CLI TUI **32 → 31**; other plugin files **6 → 6**). No source files were renamed; deployed CLI/TUI entrypoints, wire shapes, terminal process behavior, native executable paths, six-field HHError propagation, Session order and dirty changes were retained.

## Accepted source paths

1. `plugins/chat-workspace/cli/runtime/src/package/terminal-bridge.ts` and `plugins/chat-workspace/cli/runtime/src/package/host-ui-buffers.ts`
   - Removed the direct `terminal-bridge.ts → host-ui-buffers.ts` import. The terminal bridge is now the sole owner of its request `push` adapter and the existing serialized native input queue, attach/detach selection, stream gate, output/error dispatch and cancellation behavior. Removed the former `createHostTerminalRequestBuffer` factory from the unrelated Chat/UI buffer module after repository-wide usage search found the bridge to be its sole caller. The bridge's published `TerminalRequestBuffer` type remains the same; no downstream source was using the removed standalone factory or its extra subscribe member.
2. `plugins/chat-workspace/cli/tui/src/terminal/index.ts`
   - Changed the terminal entrypoint re-export from the compatibility `buffers.ts` leaf to `buffers.public.ts`, the existing owner of terminal buffer operations. Exported API names and types are unchanged. Removes `terminal/index.ts → terminal/buffers.ts`.
3. `plugins/chat-workspace/cli/runtime/src/package/session-runner-response.shared_leaf.ts`
   - Removed the forbidden shared-leaf-to-shared-leaf import from `../lib/json-object.shared_leaf.ts`. The Session worker reply decoder now validates its own response, event and reference object structure at the wire boundary, retaining the same reply variants, event fields and error wording. `WorkerResponse` continues to come from the declaration-only `session-runner.contract.ts`.

## Audit verification

- Immutable baseline: `.verify-audit/include-import-only-baseline-20261107-wave2.json`. Ran `node .verify-audit/run-include-import-only.mjs`; root direct **545 → 536**, naming/header pairs **65 → 65**, parse/resolution blockers **258 → 258**, include/import cycles **3 → 3**. Exact direct diagnostic multiset key `[rule,file,data.target,data.specifier,data.kind,data.reason]`: **0 new** globally and **0 new** in this owner; 9 removed globally, 3 in this owner. Other workers concurrently own the remaining global reductions.
- Broader strict baseline: `.verify-audit/include-import-full-crosscheck-final-20261107.json`. Ran `node scripts/architecture/check_source_boundaries.mjs --format json`; exact `[rule,file,full data]` multiset **1514 → 1505 violations**, **0 new** globally and **0 new** in this owner. Strict remains red from baseline debt, not these changes.
- `git diff --check` against the four source paths: **PASS**. No checker, baseline, test, allowlist or foreign owner files were edited.

## Build, typecheck and tests

| Check | Outcome |
| --- | --- |
| CLI runtime `bun run typecheck` | PASS |
| CLI production `bun x tsc --noEmit -p tsconfig.production.json` | PASS |
| CLI focused Hub/Terminal/Watchdog tests | 9 pass, 3 intentionally skipped, 0 fail |
| CLI full `bun run test` | 127 pass, 11 intentionally skipped, 0 fail |
| TUI `bun x tsc --noEmit` | PASS |
| TUI direct `bun test --preload @opentui/solid/preload test/all.test.tsx` | 1 pass, 0 fail |
| TUI full `bun test --preload @opentui/solid/preload test` | 78 pass, 1 intentionally skipped, 0 fail |
| CLI runtime `bun build src/main.tsx --target=bun --packages external --outdir .worker5-validation` | PASS, 62 modules |
| TUI `bun build src/host_cli_runtime.tsx --target=bun --packages external --outdir .worker5-validation` | PASS, 52 modules |
| Root `npm run verify:quick` | 17/17 checks PASS, including 37 guardrail tests |

Both temporary `.worker5-validation` build directories were removed after successful builds. The TUI package's existing `bun run test` script fails before collecting tests because it invokes `bun --preload ... test/all.test.tsx` rather than `bun test ...`; running the full test tree directly passed. The script/package file was outside the authorized source-fix scope and was not changed. Repository-wide `verify:semantic` (build/install/test across other owners) was not invoked; relevant production typechecks, full owner suites, builds and both audit profiles completed separately.

## Reverted paths

None. No risky trial was retained.

## BLOCKED_RISK

- `cli/runtime/src/lib/conversation-api.ts → file-lock-api.ts`: moving the lock owner requires a coordinated conversation lease and repository commit/rollback redesign; unsafe as an import-only correction.
- `cli/runtime/src/lib/session-config-api.ts → context-prompt-api.ts` and `→ cos-endpoint.ts`: session config, trusted model URL binding and context-prompt composition need an explicit Public ownership change. Moving only imports risks configuration timing and validation.
- `cli/runtime/src/package/session-runner-local.ts → vendor-idle-watchdog.ts` and `→ session-access-lease.ts`, together with Worker/Hub transport edges: tightly coupled to resident runtime registration, cancel ordering, lease close and failure reporting; further restructuring needs owner-level lifecycle tests.
- `cli/runtime/src/package/terminal-bridge.ts → terminal-errors.ts` and `→ hub-channel.ts`: keep native IPC receipts, strict six-field normalization and terminal lifecycle intact until an explicit coherent Public/leaf split can be verified.
- `cli/runtime/src/lib/plugin-hub-client.ts → package/plugin/src/protocol.ts` and multiple CLI/TUI compatibility/renderer re-exports: their current source identities and protocol consumers need contract-level redesign; replacing them with role-only aliases or wrappers would not solve ownership.

No Linux source was edited. The remaining owner diagnostics are documented baseline debt; no unsupported reduction is claimed.
