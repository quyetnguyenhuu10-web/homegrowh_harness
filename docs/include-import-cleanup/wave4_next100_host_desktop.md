# Wave 4 next-100 — Host Desktop worker 8

## Ownership and verified outcome

Authorized scope: `host/desktop/**` and this report. The shared working tree contains extensive unrelated concurrent edits. This worker **retained no Host source changes**: the only authored persistent result is this report. No test, checker, baseline, role suffix, CSS, scroll, typography, native/session API, or outside-owner source was edited.

The immutable baseline files are `.verify-audit/include-import-only-baseline-20261107-wave4.json` (323 direct role findings, Host 22) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1193 strict diagnostics, Host 44). At the last audited shared-tree snapshot, the narrow total was approximately **291** (Host **16**), strict approximately **1143** (Host **34**). Counted exact comparisons `[rule,file,data.target,data.specifier,data.kind,data.reason]` for narrow and `[rule,file,full data]` for strict yielded **zero NEW Host and zero NEW global signatures**. The prior Host 22→16 and 44→34 improvements were completed by previous/concurrent owners and **are not newly credited to this worker**. Snapshot totals can move as independent workers edit other scopes. Both checkers still exit nonzero for pre-existing baseline debt.

## Requested workspace composition: blocked by source-pinned direct constructors

Two original Host direct edges remain:

- `host/renderer/src/extension_workspace.owner.ts → extension_notifications.owner.ts`, supplying the canonical `createExtensionNotifications` factory; notifications own the same DOM stack, five-entry limit, copy/disclosure state and error lifetime.
- `host/renderer/src/extension_workspace.owner.ts → extension_tabs.owner.ts`, supplying canonical `createExtensionTabs` and `EXTENSION_STORE_ID`; tabs own keyed navigation, DOM nodes, retention/disposal policy, history, browser URL metadata and independent tab state.

The requested architectural target is to compose both implementations at `desktop_preload.public.ts` and inject typed factory ports via one declaration-only workspace-owned contract. However, four already source-pinned Electron browser tests bundle **only** `extension_workspace.owner.ts` directly into an isolated browser fixture (not `desktop_preload.public.ts`), and call `createExtensionWorkspace(execute, contributions[, copyRaw])` **without** factory ports: `extension-switch.browser.cjs`, `extension-conversation-reuse.browser.cjs`, `extension-retained-lifecycle.browser.cjs`, and `extension-tab-lifecycle.browser.cjs` (other Overview fixture likewise imports the same module). These fixtures need actual tabs/notifications implementations and independent DOM/state lifecycles. Making injected ports required would sever the browser-only owner constructor and change existing source-facing API behavior; preserving no-port callers via an automatic import reintroduces the exact forbidden owner→owner edges, and globals, runtime dynamic import, duplicate helpers or hidden facades would merely disguise dependency debt.

**Decision:** do not implement or retain a misleading injection-only change under the constraints prohibiting source-pinned test edits, semantic degradation or hidden dependencies. Proper completion needs explicitly coordinated migration of those direct-constructor consumers to a genuinely Public-owned composition entry, or a separate source contract update approved across owners. Those outside-scope fixtures were **not** edited.

## Reverted experiment

Examined one alternate safe-looking Host boundary: in `src/extension_runtime.owner.ts`, move the type-only imports `PluginHandle` and `PluginApiHandle` from private `package/plugin/src/plugin.ts` to the already imported package facade `package/plugin/src/index.ts`. The package facade already re-exports the exact types. TypeScript passed and narrow fell by one, **but strict revealed a NEW `INDIRECT_SOURCE_BOUNDARY`**:

```text
host/desktop/src/extension_runtime.owner.ts
  → package/plugin/src/index.ts
  → package/plugin/src/plugin.ts
  → package/plugin/src/result.contract.ts
```

**Fully reverted immediately**, restoring the original imports. No strict regression or type/implementation change survived. Previous Host owner had similarly rejected inferred registry-handle types for this precise indirect dependency.

## Checks performed (before and after rollback)

| Command / check | Observed result |
| --- | --- |
| `npm --prefix host/desktop run typecheck` | **PASS** |
| `npm --prefix host/desktop run build:js` | **PASS**; Desktop runtime and Electron Node workspace backend emitted; build source changes not retained by this worker |
| Six focused unit files: extension notifications, tabs, boundary ports, search, icon, panel reuse | **22 pass / 0 fail** |
| `node host/desktop/test/extension-switch.browser.cjs` | **PASS** — same cover handed off only after old backend cleared |
| `node host/desktop/test/extension-retained-lifecycle.browser.cjs` | **PASS** — independent retained panels survive repeated switches/hide/reopen |
| `node host/desktop/test/overview-panel.browser.cjs --dom-only` | **PASS** |
| `node host/desktop/test/extension-tab-lifecycle.browser.cjs` | **FAIL** without source changes — source-pinned fixture supplies `contributions` lacking `ownsView`; `contributions.ownsView is not a function` |
| `node host/desktop/test/extension-conversation-reuse.browser.cjs` | **FAIL** without source changes — `Did not settle: reopen after quick collapse` |
| `bun test ./test/` from `host/desktop` | **73 pass / 5 fail**, 78 tests, 25 files; details below |
| Root `npm run verify:quick` | **17/17 PASS**, guardrail regression suite 28/28 |
| Exact frozen narrow and strict baseline delta | **0 NEW Host; 0 NEW globally**, after the experiment was reverted |

Full host-suite failures observed: (1) `boundaries.test.ts` sees renderer source imports that violate its Chat Workspace neutral-wire expectation outside this owner; (2) `extension-runtime.test.ts` process extension load/shutdown assertion; (3–4) `plugin-language-contract.test.ts` expects missing `plugins/chat-workspace/src/i18n/vi.json` and `plugins/chat-ui-react/src/i18n/vi.json`; (5) `workspace-electron-node.test.mjs` actual Electron Node bootstrap test times out at 5000 ms. These occurred with all worker trial source edits reverted. None were “fixed” by changing a test, an outside-owner source or observed runtime behavior.

## Remaining Host boundary blockers

In addition to both workspace owner→owner edges, the remaining direct Host findings reflect: Public↔Public wire helpers; direct private PluginRegistry contracts and cross-owner runtime loader boundaries; owner modules that need canonical six-field desktop error/object validation; and source/deployment-pinned `main.ts` / `preload.ts` entry imports. Replacing them by suffix renames, dummy reexports, local duplicate error constructors or hidden indirection was rejected. **Incremental new direct-removal contribution for this worker: 0**, with zero new audit debt.
