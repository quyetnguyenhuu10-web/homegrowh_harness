# Wave 4 — Session Runtime V2 SDK (worker 9 additional owner)

## Accepted result

**One original, genuine direct import/re-export role violation was removed** from `lib/session-runtime-v2/**`. The immutable Wave 4 baseline is `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323** direct globally, **9** in this SDK owner, **26** naming/pair, **2** cycles, **247** blockers) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1193** total strict, **9** in this SDK owner).

Checked owner results: **9 → 8 narrow direct** and **9 → 8 strict**, zero new owner narrow/strict signatures. Comparison uses the complete narrow tuple `[rule,file,data.target,data.specifier,data.kind,data.reason]` and strict tuple `[rule,file,data]`, excluding diagnostic line numbers. Exact frozen narrow multiset had **zero new findings globally** at the comparison checkpoint. Full strict source model had **zero new SDK owner findings**; foreign concurrent edits left newly visible strict diagnostics from `package/plugin` and `plugins/native-mcp` at the comparison checkpoint. Those files were outside this worker's ownership and reported to prime. Root strict totals are not attributed to this worker.

### Retained change — the command receipt type belongs to its contract

`src/session_api.public.ts` previously imported the `CommandResult` type through the runtime implementation's public API using:

```ts
export type { CommandResult } from "./runtime.public.js";
```

The canonical declaration already exists in `src/runtime/host.events.contract.ts` and is also exported by the runtime facade. The session facade now re-exports **that exact existing declaration** directly:

```ts
export type { CommandResult } from "./runtime/host.events.contract.js";
```

This eliminates the frozen `SOURCE_ROLE_BOUNDARY` direct `re-export` from `lib/session-runtime-v2/src/session_api.public.ts` to `lib/session-runtime-v2/src/runtime.public.ts`, leaving the separately recorded runtime **value import** intact. It removes a compile-time dependency on an implementation where a contract suffices; the published `CommandResult` type identity, `.d.ts` shape, runtime exports, CLI paths and public Session APIs remain unchanged. No new runtime module or alias was created and no implementation logic was duplicated. The existing `src/index.ts` package export still resolves the same `CommandResult` symbol through `session_api.public.ts`.

## Validation

| Check | Observed result |
| --- | --- |
| `npm --prefix lib/session-runtime-v2 run typecheck` | **PASS** |
| `npm --prefix lib/session-runtime-v2 run build` | **PASS** |
| Focused SDK contracts, host, peer, provider tests (16 total) | **13 PASS / 3 FAIL** (same unrelated baseline categories below) |
| Full `npm --prefix lib/session-runtime-v2 test` | **48 PASS / 7 FAIL / 2 SKIP**, 57 total; matches the specified starting baseline exactly |
| Root `npm run verify:quick` | **17/17 PASS**; guardrail regression **28/28 PASS** |
| `git diff --check -- lib/session-runtime-v2/src/session_api.public.ts` | **PASS** |
| Narrow frozen exact multiset | **zero new globally** at source checkpoint; SDK **9 → 8** |
| Strict frozen exact multiset | **zero new SDK owner**; SDK **9 → 8** |

The seven full-suite failures, all outside the changed type re-export, were:

- `extension-group.test.mjs`: expected old exposed extension tools (`RequestWorkspaceAccess`, `LoadTool`, `ListMcp`, `LoadMcp`) but actual provider-visible list is `ToolCatalog`, `Execute`.
- Two `multimodal-settings.test.mjs` assertions: same obsolete extension tool list, and no `codexModels` in the current static model catalog.
- `public-leaf-boundaries.test.mjs`: old test allows only `*.shared_leaf.js` imports from leaf files, rejecting existing type-only `./error.contract.js` in `commands.ts`.
- Two `runtime-launch.test.mjs` cases and one `runtime-process-exit.test.mjs`: test failure message calls `JSON.stringify` on a value containing `BigInt`, throwing `Do not know how to serialize a BigInt` before the assertion's intended native result can be assessed.

No test or checker expected values were edited to hide those existing failures. No native Session V2 executable, terminal lifecycle, HTTP/WS transport, cache/compaction policy, error schema, installer, UI, or Linux source was changed in this worker assignment.

## Remaining eight frozen direct edges — blocked by real identities

| Original direct edge | Reason kept |
| --- | --- |
| `src/credential.ts → credential.public.ts` | Exercised legacy ESM `dist/credential.js` entrypoint in credential multicall tests; removing its implementation forwarding would break a caller's original import path |
| `src/runtime/host.ts → host.public.ts` | Exercised `dist/runtime/host.js` route for `RuntimeHost` in peer/startup tests; class implements the real process/Hub/cleanup lifecycle in the Public implementation |
| `src/runtime.ts → runtime.public.ts` | Exercised `dist/runtime.js` compatibility route for runtime startup/shutdown/session commands; runtime state must share one canonical owner |
| `src/static_config.ts → static_config.public.ts` | Exercised legacy `dist/static_config.js` route for session config/model mapping while other consumers also directly import `static_config.public.js` |
| `src/runtime.public.ts → runtime/host.public.ts` | Persistent runtime lease Public owns conversation/terminal lease maps and composes actual native `RuntimeHost` process, Hub and resource cleanup; replacing it with a renamed leaf or thin alias would hide the live resource owner |
| `src/session_api.public.ts → credential.public.ts` | Named Session Model facade includes the genuinely independent set-credential operation; direct replacement would duplicate secret validation, executable selection and native HHError handling |
| `src/session_api.public.ts → runtime.public.ts` (value import) | Named and typed Session facade composes live native runtime open, event, stream, cancel, lease and command IDs; deleting this edge requires moving ownership of several live stateful APIs and maintaining direct SDK entrypoints |
| `src/session_api.public.ts → static_config.public.ts` | Named/model Session facade composes TOML/provider/model config mapping currently owned by `static_config.public.ts`; duplication or a shared leaf carrying this orchestration would violate the dependency rules |

The baseline counts four exercised compatibility surfaces and four genuine Public implementation composition edges. Merely using a barrel import, suffix rename, dynamic import, fake contract proxy, duplicate logic or hidden transitively resolved dependency would not be an accepted removal under the task contract. Eliminating these eight requires an agreed coordinated API/source-owner redesign with a migration strategy for the currently exercised concrete module identities; it exceeds the narrow safe edits permitted here.

## Reverted/unused edits and handoff

No trials were reverted: only one accepted source change was applied, plus this report. The SDK already had extensive concurrent dirty worktree edits when assigned; this worker preserved them and did not reset/reformat/touch any tests, baseline, checker, other owner sources or mapped running processes.

**Worker 9's contribution to the additional-100 target is exactly one confirmed frozen direct finding.** Remaining eight must continue to count until a real ownership change can be proven with source-path consumers, native lifecycle tests and unchanged error contracts.
