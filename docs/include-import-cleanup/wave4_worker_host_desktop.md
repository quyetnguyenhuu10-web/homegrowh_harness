# Wave4 Host Desktop — worker 2 report (2026-11-07)

## Scope and result

Exclusive source owner: `host/desktop/**`. This report is under `docs/include-import-cleanup/wave4_worker_host_desktop.md`. The read-only audit baselines, checker, tests, and other owners were not edited. The shared dirty worktree was preserved.

The immutable Wave4 **direct diagnostic count for Host Desktop decreased from 32 to 22**, with **zero new exact** `[rule,file,data]` signatures, i.e. **10 fewer original Host findings**. Nine of those reductions are directly attributable to this worker's source changes; one signature in `extension_uninstall.owner.ts` was already absent from the live worktree when this newly scoped task began, and is not claimed as a new fix by this worker. The remaining 22 original Host diagnostics require further scoped architectural work.

## Accepted changes and ownership rationale

1. `desktop_host.system_ipc.support_public.ts`, `desktop_host.extension_commands.support_public.ts`, `desktop_host.models.support_public.ts`, `desktop_host.public.ts`: Host Public now supplies the **existing** canonical `error`/`object` functions to its support operations. These support modules depend on the published **declaration-only** `@hh/desktop-protocol/types` contract, not a sibling runtime Public implementation. Their existing request/error result shapes and IPC authorization checks are preserved. **Three original direct findings eliminated**.
2. `desktop_host.workspace_runtime.support_public.ts`, `extension_runtime.owner.ts`, `desktop_host.public.ts`: built-in Workspace plugin loading is now supplied as the explicit `loadWorkspacePlugin` port from the **already existing extension-runtime PluginRegistry owner**. It still invokes `new PluginRegistry().load(manifestPath)`, checks and propagates the real loading error, and does not attach the built-in Workspace to installed-extension residents. Workspace support receives the existing Host Public `invoke`, `resultError`, `error` and `object` operations. Original manifest identity, capabilities, HTTP origin, grant, Job owner, child launch, stdout/stderr and cleanup order remain. This removes its cross-owner raw Registry import, PluginHandle implementation type import, error-contract runtime dependency and sibling protocol Public dependency: **four original direct findings eliminated**.
3. `desktop_host.models.support_public.ts`: model-registration support has a generic `Handle` port inferred from the supplied runtime resolver/invoker, retaining the concrete PluginHandle type at composition without importing a foreign implementation type into the support group. **One original direct finding eliminated**.
4. `desktop_host.public.ts`: its `PluginHandle` type derives from the existing `createExtensionRuntimeOwner(...).resolveExtension` return type, with one authoritative type owner and no duplicated plugin contract. **One original direct finding eliminated**.

**Total newly implemented: 3 + 4 + 1 + 1 = 9.** Original-wave4 owner baseline reduction **10** includes one already-resolved original signature described above.

`host/desktop/package.json` and `package-lock.json` now declare the local, independently published `@hh/desktop-protocol` dependency used strictly through its exported `./types` declaration subpath. The package was installed locally; this is a declared SDK dependency rather than an internal source/dist path alias.

## Validation

- **Exact narrow multiset** `[rule,file,data]` (including diagnostic multiplicity): baseline direct **424**, live snapshot **340**, **zero new**. Host owner **32 → 22**, **zero new**. Naming/header-pair diagnostics **26 → 26**, zero new. Parse/resolution blockers **251 → 247**, zero new (Host **8 → 7**).
- **Exact full strict multiset** `[rule,file,data]`, including indirect source-boundary and all other categories: immutable baseline **1329**, latest live snapshot **1219**, **zero new globally** and none in Host Desktop. The shared-worktree global totals also contain independent workers' repairs.
- `npm run typecheck` from `host/desktop`: **pass**.
- Direct esbuild of both Electron entrypoints (`src/main.ts`, `src/preload.ts`) with `bundle:true`, `platform:node`, `format:cjs`, `write:false`: **pass**, two generated in-memory outputs and no filesystem output.
- Root `npm run verify:quick`: **17/17 checks passed**, including **37 guardrail regression tests**.
- Focused tests for Host agent deploy, shutdown, icon/extension ports, catalog, uninstall, retained panel lifecycle and source-pinned responsibilities: **23 passed, 0 failed** (257 assertions). Additional focused `overview-action`, panel lifecycle and source responsibilities after an aborted port migration: **9 passed, 0 failed**.
- `git diff --check -- host/desktop`: **pass**, with a Git CRLF normalization warning on a preexisting unrelated CSS/workspace file, and no whitespace errors.

## Broad test limitations and reverted trials

`bun test test` in Host Desktop reached **73 pass / 6 fail** and also reported a missing stress fixture. The six failures included: a source-boundary test reading a foreign `package/chat-workspace/src/ui/host_adapter.js` import, independent extension process loader failure in `package/plugin/runtime/managed_worker.mjs` (`Managed plugin could not load: Thrown value`), two missing plugin translation JSON files under `plugins/chat-workspace` and `plugins/chat-ui-react`, and an Electron Node Workspace integration failure. The stress test requires missing `host/desktop/src/backend/transcript.js`. These are outside the changed Host execution paths; the existing process-extension branch in `extension_runtime.owner.ts` was not modified. No foreign owner was touched to mask these failures.

The following experiments were **fully reverted**:

- Pointing support directly to `package/desktop_protocol/src/protocol.contract.js` or the package runtime Public API: each introduced a new strict cross-owner source/Public violation. The final code uses the declared `@hh/desktop-protocol/types` type-only export with Host-supplied runtime policy.
- Consolidating extension-runtime `PluginApiHandle` and `PluginHandle` type imports through `package/plugin/src/index.js` introduced a new indirect strict dependency through `result.contract.ts`; restored the original plugin type import.
- Injecting protocol operations into `view_contributions.owner.ts` broke a test directly constructing its existing no-argument API; restored its original public function signature and the preload call sites. No additional reductions were claimed for this reverted trial.

No role suffixes were renamed, no new compatibility aliases or duplicated helpers were created, no tests or baselines were weakened, and no active Electron or native processes were killed.
