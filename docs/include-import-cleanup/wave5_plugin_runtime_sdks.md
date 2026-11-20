# Wave 5 — Plugin Loader and Session Runtime V2 SDKs (worker 10)

## Scope, attribution and immutable checks

Owned only `package/plugin/**`, `lib/session-runtime-v2/**`, and this report. Read the repository `AGENTS.md`, `CONTRACT.md`, `docs/ENGINEERING_RULES.md`, `docs/ERROR_SCHEMA.md`, the Wave 4 Runtime SDK report, and the live authored source paths and direct callers. The immutable baselines are `.verify-audit/include-import-only-baseline-20261107-wave4.json` (323 direct globally) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1193 diagnostics).

**Zero additional direct violations removed by this worker; no retained source edits.** The plugin Loader had already been refactored in the dirty shared tree by other owners. Its prior registry/module physical coalescence attempt was explicitly prohibited in this assignment because it broke module loading and source-pinned tests, and was not repeated. Existing scoped dirty changes were preserved without resetting or modifying unrelated files.

| Direct include/import boundary | Frozen Wave 4 | Current snapshot | Newly introduced |
| --- | ---: | ---: | ---: |
| Entire repository | **323** | **258** | **0** |
| `package/plugin/**` | **19** | **16** | **0** |
| `lib/session-runtime-v2/**` | **9** | **8** | **0** |

| Full strict source analysis | Frozen Wave 4 | Current snapshot | Newly introduced |
| --- | ---: | ---: | ---: |
| Entire repository | **1193** | **1079** | **0** |
| `package/plugin/**` | **48** | **42** | **0** |
| `lib/session-runtime-v2/**` | **9** | **8** | **0** |

The comparison used exact global multisets `[rule,file,full data]`, including multiplicities and indirect strict diagnostics. It was computed in memory with the repository's existing `inventory` and `analyzeSourceModel` functions, using the exact direct-edge filter from the read-only narrow checker. No checker, test or frozen baseline was edited. Current 16/8 direct findings and 42/8 strict findings include earlier owner work; **none is claimed as an incremental Wave 5 reduction by this worker**.

## Candidate reviewed and source write blocked

The public `package/plugin/src/index.ts` entrypoint re-exports `is_hh_error` and `normalize_error` through the old compatibility module `./error.js`. That module merely re-exports the exact functions already implemented/exported by `./error.shared_leaf.js`; both public and compatibility paths are still consumed. Sourcing the public re-exports directly from the existing canonical shared implementation appeared to eliminate one extra compatibility hop while preserving the functions' identity, six-field HHError behavior and old `error.ts` module.

An atomic source patch failed with a filesystem write error and rolled back. A **single** guarded normal write, only after verifying the exact previous line still existed, also failed with **Windows `UNKNOWN` on opening `D:\homegrowh_harness\package\plugin\src\index.ts`**. The file remained unchanged. There was no forced rewrite, process kill, mapped-file overwrite, permission change or retry loop. As no code change was accepted, **no reduction is claimed** for that candidate.

## Remaining dependencies and why they were preserved

- Plugin `hub_service.ts → loader/registry.ts` retains a canonical resident registry and cached handles; `loader/registry.ts → loader/module.ts` holds manifest, AJV and load/instance lifecycle. Moving one facade re-export without relocating the real owner would only hide an indirect dependency. The source-pinned module paths and Loader tests prevent the prohibited physical merge.
- Plugin `service/main.ts → service/service.ts` and `service/service.ts → service/discovery.ts` connect the resident Message Hub process loop, capability instance registry, metadata discovery, dependency validation and dispatch policy. Existing tests directly import `service/service.ts` and `service/discovery.ts`; duplicating or renaming their implementations would break source identity. The direct `service/main.ts → lib/message_hub/ts/hub-channel.ts` import also represents a real runtime transport dependency, not a dead re-export.
- Plugin's `index.ts`, `loader.ts`, error and Result compatibility module paths preserve published and tested ESM surfaces. Error normalization comes from the original `@hh/error-contract` authority and recursive causes must not be copied or redefined in a local contract.
- Runtime SDK `runtime.public.ts → runtime/host.public.ts` owns a single actual `RuntimeHost` with native child process, Message Hub and cleanup state. Runtime `session_api.public.ts` composes `runtime.public.ts`, `credential.public.ts` and `static_config.public.ts` to expose the established native command/model entrypoints. Persistent Terminal leases are bound to conversation/runtime identity; no registry map or command IDs were duplicated or redirected.
- The four runtime compatibility files `credential.ts`, `runtime.ts`, `runtime/host.ts` and `static_config.ts` continue to re-export existing Public implementations. Tests use their exact historical built paths, especially `dist/runtime/host.js` and `dist/static_config.public.js`. Removing those entrypoints solely for diagnostic score would be incompatible.

The Runtime SDK's earlier Wave 4 report documents the one authentic type-only `CommandResult` edge removal already completed; it was not counted again. No Linux, `package/chat-workspace`, `plugins/chat-workspace`, `package/chat-ui-react`, `package/sessions_v2`, or root checker/test source was touched.

## Builds and tests

| Check | Observed result |
| --- | --- |
| `npm --prefix package/plugin test` | **49 PASS / 0 FAIL**; includes successful TypeScript build |
| `npm --prefix package/plugin run typecheck` | **PASS** |
| `npm --prefix lib/session-runtime-v2 test` | **48 PASS / 7 FAIL / 2 SKIP**; includes successful TypeScript build |
| `npm --prefix lib/session-runtime-v2 run typecheck` | **PASS** |
| Frozen direct and broad strict exact global comparison | **0 NEW**, including both owners |

The seven Runtime SDK failures match the prior Wave 4 baseline: two checks expect old individual extension tool names rather than current `ToolCatalog`/`Execute`; one expects nonexistent `codexModels` from shipped static settings; one incorrectly rejects a pure `error.contract` type import; three tests fail when their diagnostic code tries to `JSON.stringify` a native `BigInt` value. Tests were not altered to disguise these pre-existing issues.

## Handoff

This owner contributes **0** additional safely verified direct removals in Wave 5. Both scopes build and typecheck; the full Plugin suite is green and the Runtime suite reproduces its known 48/7/2 outcome. The one small candidate write could not be safely committed because Windows denied opening its mapped source path. Further work requires an intentional API/source identity migration with corresponding owners and consumers, beyond this disjoint assignment.
