# Wave 4 — Host Desktop owner (worker 8)

## Scope and outcome

Changed only `host/desktop/**` and this report. Compared against immutable narrow baseline `.verify-audit/include-import-only-baseline-20261107-wave4.json` and strict baseline `.verify-audit/include-import-strict-baseline-20261107-wave4.json`. The Host owner went **22 → 17** exact original direct include/import findings: **5 removed**, **0 new**. Strict Host diagnostics went **44 → 36**: **8 exact originals removed**, **0 new**. Full-tree narrow currently **323 → 306**, strict **1,193 → 1,162**, both **zero new exact signatures** at the final recorded audit; other-owner reductions were concurrent and are not credited to this worker.

The narrow signature is `[rule,file,data.target,data.specifier,data.kind,data.reason]`; the strict signature is `[rule,file,full data]`. Both comparisons used counted multisets, not only total counts, without editing either checker, test, baseline, or frozen source identity. The remaining 17 Host direct findings and existing cross-repo violations are not claimed resolved.

## Retained changes and owner intent

1. **Agent deploy support: 1 direct removed.** `desktop_host.agent_deploy.support_public.ts` no longer imports `./desktop_protocol.public.js`. It receives the existing canonical `error` function as a required capability in its `protocol` port from `desktop_host.public.ts`; `Result` is type-only from the declared `@hh/desktop-protocol/types` entry. Agent publish/install/open flow, staging and rollback order stay in the same support owner. Original exact edge: `SOURCE_ROLE_BOUNDARY agent_deploy.support_public.ts → desktop_protocol.public.ts`.
2. **Panel lifecycle owner: 3 direct removed.** `desktop_host.panel_lifecycle.support_public.ts` now has `DesktopPanel<Handle>` inferred from the actual `resolveExtension` and `invoke` callbacks. It no longer imports the private `package/plugin/src/plugin.ts` contract. The Host Public composes its existing six-field error factory and `normalize_error` through explicit `protocol.error` and `normalizeError` ports; neither operation has been reimplemented. The panel group owns its small object shape test for response validation. `DesktopRequest` and `Result` are type-only from `@hh/desktop-protocol/types`. Original exact edges: `panel_lifecycle.support_public.ts → package/plugin/src/plugin.ts`, `→ package/error_contract/error.d.mts`, and `→ desktop_protocol.public.ts`. The existing panel-generation, revision, retained-panel, teardown and cleanup-error causes remain in place.
3. **Overview presentation: 1 direct removed.** `overview_panel.owner.ts` takes the Host Public's existing `error` function through `createOverviewPanel` options, composed by `desktop_preload.public.ts`. Overview presentation types come from `@hh/desktop-protocol/types`. DOM attachment validation still raises the same canonical error in production. Original exact edge: `overview_panel.owner.ts → desktop_protocol.public.ts`.

Retained paths: `host/desktop/src/desktop_host.agent_deploy.support_public.ts`, `desktop_host.panel_lifecycle.support_public.ts`, `desktop_host.public.ts`, `desktop_preload.public.ts`, and `overview_panel.owner.ts`.

## Validation

| Check | Result |
| --- | --- |
| `npm --prefix host/desktop run typecheck` | **PASS** after all retained source edits |
| `npm --prefix host/desktop run build:js` | **PASS**, including the final edits |
| Focused Bun tests: `agent-deploy-owner`, `panel-lifecycle-owner`, `source-responsibilities`, `overview-action`, `overview-catalog` | **14 pass, 0 fail**, across independent focused runs |
| `git diff --check` on five retained source paths | **PASS** |
| Narrow frozen-wave4 exact multiset | Host **22 → 17**, global **323 → 306**, **0 NEW** |
| Strict frozen-wave4 exact full-data multiset | Host **44 → 36**, global **1,193 → 1,162**, **0 NEW** |
| Full `bun test ./test/` (after final source and JS build) | **74 pass / 4 fail**: four existing failure names also observed in Wave 3 |

The four final full-suite failures: the Chat Workspace renderer source-boundary assertion reads `./host_adapter.js`; managed plugin worker load fails with `Managed plugin could not load: Thrown value` and disconnects; two i18n tests cannot find `plugins/chat-workspace/src/i18n/vi.json` and `plugins/chat-ui-react/src/i18n/vi.json`. An earlier run had **73 pass / 5 fail** because the Electron Node workspace smoke test hit its five-second timeout even though it printed PASS; after the final JS build, that test completed successfully and final suite was **74 pass / 4 fail**. The four remaining failures are outside the five retained source-path changes according to available evidence, but a clean full-suite PASS is not claimed.

## Reverted attempts and limits

- An `overview_panel.owner.ts` runtime import from `@hh/desktop-protocol` was rejected because it produced a new leaf→Public direct finding. Reverted that import and used the typed contract/Host Public error port instead.
- Inferring the runtime `PluginHandle` from `PluginRegistry.load` in `extension_runtime.owner.ts` removed one narrow finding but created a **new** strict `INDIRECT_SOURCE_BOUNDARY` path through `package/plugin/src/index.ts → plugin.ts → result.contract.ts`. Reverted. A first ordinary rollback patch failed to write that Windows-mapped file while the parallel build ran; after the build released the file, the same ordinary rollback succeeded. No forced write, process kill, rename bypass, or unrelated reset was used.
- Existing direct test fixtures construct agent-deploy, panel-lifecycle and Overview owners without the new required error ports; their covered success paths still pass, while extra direct-fixture error-path cases would need callers to supply those ports. The real Host Public compositions supply the canonical functions. No test file was changed.
- Other Host findings involve Electron entrypoint shims, installed plugin registry/manifest APIs, direct UI tab/notification composition, and the public Desktop protocol. Removing those requires coordinated owner changes and lifecycle proof; they were left unchanged.
