# Wave 3 — Host Desktop owner (worker 5)

## Scope and result

Ownership was restricted to `host/desktop/**` plus this report. The immutable narrow baseline is `.verify-audit/include-import-only-baseline-20261107-wave3.json`; the strict baseline is `.verify-audit/include-import-strict-baseline-20261107-wave3.json`. The Host started with **36 confirmed direct** include/import findings and finished with **32**: **4 exact original signatures removed, 0 new Host or global narrow signatures** at the final audit checkpoint. No role renames, suppressions, duplicate runtime helpers, source compatibility facades, baseline/checker/test edits, CSS/scroll/typography edits or Linux changes were retained. All four retained source files were already modified in the large dirty worktree; it was not reset.

## Retained substantive owner fixes

1. **Renderer-acknowledgement IPC owner** — `host/desktop/src/desktop_host.agent_renderer.support_public.ts` and `host/desktop/src/desktop_host.public.ts`:
   `createDesktopAgentRendererBridge` receives the **same** canonical `error` and `object` functions from its sole owning Host Public composition. It still directly owns request-ID allocation, pending ACK map, timeout, renderer-disposal cancellation and Electron reply validation. Only `desktop_host.agent_renderer.support_public.ts → desktop_protocol.public.ts` was removed; the six-field error identity and original functions remain unchanged.
2. **Agent extension deployment handoff** — `host/desktop/src/desktop_host.agent_deploy.support_public.ts`:
   the support group carries a generic, opaque `StagedHandle` between `stageExtension`, the existing install-validation callback, and the model-registration callback. It never dereferences plugin fields and therefore no longer imports the private `package/plugin/src/plugin.ts` `PluginHandle` type. The runtime still owns staged candidate promotion/disposal and the same strict error/rollback ordering. Removed `desktop_host.agent_deploy.support_public.ts → package/plugin/src/plugin.ts` without creating another implementation or changing a packaged Plugin API.
3. **Extension package validation owner** — `host/desktop/src/desktop_host.extension_package.support_public.ts` and `host/desktop/src/desktop_host.public.ts`:
   the support group consumes the Host Public's unchanged `error`/`object` functions via an explicit validation port, not a support→Public runtime import. It also accepts the minimal *structural caller capability* needed for its real behavior: `manifest.id` and the API-name list, through a generic `ExtensionHandle` that is inferred from the real `resolveExtension`/`invoke` callbacks. Native handle operations, manifest identity check, mandatory uninstall API, path containment, declaration validation, build failure propagation and process lifecycle are unchanged. Removed two exact signatures: `desktop_host.extension_package.support_public.ts → desktop_protocol.public.ts` and `desktop_host.extension_package.support_public.ts → package/plugin/src/plugin.ts`.

**Only retained worker source paths**:

- `host/desktop/src/desktop_host.agent_deploy.support_public.ts`
- `host/desktop/src/desktop_host.agent_renderer.support_public.ts`
- `host/desktop/src/desktop_host.extension_package.support_public.ts`
- `host/desktop/src/desktop_host.public.ts`

## Exact architecture audit

The narrow diagnostic multiset signature is `[rule, file, data.target, data.specifier, data.kind, data.reason]`. Counts below are the final shared-tree snapshot; reductions outside Host belong to concurrent owners.

| Narrow audit category | Immutable Wave 3 | Final | New exact signatures |
| --- | ---: | ---: | ---: |
| Direct import/include, Host owner | 36 | **32** | **0** |
| Direct import/include, whole repo | 524 | 433 | **0** |
| Naming / C++ header pairing, whole repo | 47 | 26 | **0** |
| Parse/resolution blockers, whole repo | 252 | 251 | **0** |
| Include/import-only cycles, whole repo | 3 | 3 | No new cycles observed |

Broad strict audit using exact `[rule, file, full data]` signature: **Host 79 → 71**, **0 new Host signatures**; global **1,469 → 1,339**, with **one new global signature outside Host**: `CPP_AMBIGUOUS_SYMBOL` `run_platform` at `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp:32` (Windows/Linux candidate implementations). This was reported to prime and left to its owner. Thus this worker satisfies strict **owner zero-new**, but **global strict zero-new was not achieved** in the final concurrent snapshot. Baseline strict findings themselves remain; a nonzero checker exit is not equivalent to a new Host regression.

## Checks actually executed

| Check | Result |
| --- | --- |
| `npm --prefix host/desktop run typecheck` | **PASS** repeatedly, including after final source cleanup |
| `npm --prefix host/desktop run build:js` | **PASS** twice, including after final source edits; Desktop UI and Electron Node workspace backend bundles produced successfully |
| Focused `bun test test/agent-deploy-owner.test.ts test/extension-boundary-ports.test.ts test/extension-asset-icon.test.ts test/source-responsibilities.test.ts test/panel-lifecycle-owner.test.ts` | **15 pass / 0 fail**, repeated on final source |
| `git diff --check` for the four retained tracked source files | **PASS** |
| Full `bun test ./test/` in `host/desktop` | **73 pass / 5 fail**, 1,236 assertions, 78 tests / 25 files. Same five failing test names across two complete runs. |

**Full-suite failure evidence; no expectations or tests modified:**

1. `test/boundaries.test.ts`: Chat Workspace renderer-source assertion sees `./host_adapter.js` (outside this Host owner).
2. `test/extension-runtime.test.ts`: managed extension worker fails loading the plugin from `package/plugin/runtime/managed_worker.mjs:15` (`Managed plugin could not load: Thrown value`); the worker/process buffer disconnects. This is also recorded in the previous Host Wave 2 report.
3. `test/plugin-language-contract.test.ts`: expected plugin dictionary `plugins/chat-workspace/src/i18n/vi.json` is missing (`ENOENT`).
4. The second dictionary assertion in the same file expects `plugins/chat-ui-react/src/i18n/vi.json`, also missing (`ENOENT`).
5. `test/workspace-electron-node.test.mjs`: real bootstrap test times out after 5 seconds even though its output includes `Electron Node Chat Workspace + SQLite worker PASS` and the test launcher reports a dangling process cleanup. This timeout cannot be attributed to the four code changes from the available evidence.

Full-suite **PASS is not claimed**. Repeated identical failure names and the independent focused PASS narrow the regression risk, but they are not a clean pre-change baseline proof. Neither `npm run verify:semantic` nor root `verify:quick` was run here: they act across active parallel workers and install/build other owners; the user-requested owner typecheck, JS build, focused and full suite, and both architecture audits were run.

## Reverted / blocked experiments

- **Reverted** the trial to replace support-group `./desktop_protocol.public.js` imports with direct `../../../package/desktop_protocol/src/protocol.contract.js` type imports in `desktop_host.extension_commands.support_public.ts`, `desktop_host.models.support_public.ts` and `desktop_host.system_ipc.support_public.ts`. This introduced three forbidden foreign-owner source-entry aliases in the narrow gate. All three original import specifiers and their original runtime handling are now restored, with **zero new** resulting diagnostics.
- **Reverted** temporary canonical-validation dependency ports in those same three support groups and their Host Public composition callsites because their remaining genuine Result/DesktopRequest *type* import still carried the original direct signature. Retaining API churn without reducing a diagnostic would have been misleading.
- **Abandoned without source changes** trials to remove the unused private PluginHandle type from model registration and to shift workspace-runtime error normalization into its Public caller. Windows user-mapped source-file sections caused ordinary `apply_patch` to reject writes to `desktop_host.models.support_public.ts` and `desktop_host.workspace_runtime.support_public.ts`. No force writes, file-rename bypasses, process kills, edits to unrelated owners or forced unlocks were attempted. A later ordinary patch successfully completed the necessary reversions in the original three support files.

## BLOCKED_RISK

- Remaining Host direct findings mostly involve `desktop_protocol.public.ts`'s real public wire/validator implementation, support's *type-only* `Result`/`DesktopRequest` contract use, and host Public↔Public source identities. The genuine package entry `@hh/desktop-protocol/types` would require a coordinated declared dependency, installed package metadata, and clean package-lock/update validation; importing the foreign `src/protocol.contract` directly is not a valid substitute.
- Existing Host→private `package/plugin/src/index.ts`, `package/plugin/src/plugin.ts`, Loader manifest and process-buffer references reflect a real cross-package Loader migration problem. Redirecting to `@hh/plugin` without the declared, packaged and tested dependency boundary (and without resolving `parseManifest`'s public status) would create new dependency/build findings or alter extension startup semantics. No fake package aliases were introduced.
- Agent-control, catalog, panel lifecycle, extension tabs/notifications, Overview, and view contributions require strict UI lifecycle, native IPC identity, six-field error and source-path compatibility. Their tests use some constructors directly; required new dependency ports or moving implementation without a coordinated caller migration could break consumers. Active CSS, scroll and typography were explicitly excluded.
- `main.ts` and `preload.ts` are original Electron executable entrypoints whose import of Public belongs to deployment identity; changing their role names just to satisfy a filename-based checker would not constitute a real ownership fix. Linux-specific changes were skipped.

**Outcome:** four safe confirmed Host direct edges removed, none added locally, no preserved semantic behavior changes demonstrated by the focused tests. The 32 remaining Host direct findings and unresolved full-suite/global strict failures remain explicitly open.
