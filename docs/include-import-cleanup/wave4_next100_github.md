# Wave 4 further 100 — GitHub plugin (worker 9)

## Result and immutable baselines

**Three genuine original direct include/import findings removed** within `plugins/github/**`: frozen GitHub owner **16 → 13 direct**, and broad strict original owner has the corresponding three `SOURCE_ROLE_BOUNDARY` removals. This count does not include a separate concurrent removal of a `scripts/build.ts` typography source-resolution diagnostic outside the direct set.

Frozen inputs: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (whole repo 323 direct) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (1193 strict). After each retained group I compared **exact original narrow** `[rule,file,data.target,data.specifier,data.kind,data.reason]` and **exact strict** `[rule,file,full data]` using semantic full-multiset comparison, with **zero NEW diagnostics globally** in either gate at every checked checkpoint. Global audit total moved because unrelated concurrent workers edit other owners; no foreign source was edited.

No test, checker, baseline, CSS, typography, Host active scroll, browser process, or Chrome profile was changed. Existing dirty plugin changes predate this worker and were preserved.

## Accepted group 1: divider lifecycle in its sole owner

- `src/panel/embedded.runtime.tsx`: owns the existing, unchanged `installPanelDividerOwner` implementation beside `hhGitPanelRuntime.mount`, so divider installation and teardown are scoped to the same React root lifecycle, pointer event listeners and `ResizeObserver` cleanup.
- `src/panel/divider.ts`: deleted after its sole implementation moved in full. No duplicate helper, alias, global, callback routing or extra module remains. The persisted `hh.desktop.panel.explorer.width` preference, pointer capture, keyboard movement, min/max clamp, ARIA and cleanup sequences retain their original behavior. The source-pinned test still sees `installPanelDividerOwner()` in `embedded.runtime.tsx`.

Removed original narrow signature: `SOURCE_ROLE_BOUNDARY`, `plugins/github/src/panel/embedded.runtime.tsx → plugins/github/src/panel/divider.ts`, import `./divider.js`.

## Accepted group 2: changed-path snapshot and selection state have one Public owner

- `src/changes/changes.public.tsx`: absorbed the exact `useChangesExplorer` derived tree adapter. The Hook builds the comparison-specific changed-file snapshot, exposes the original ExplorerClient interface, and invalidates already materialized directories while retaining the tree instance and virtualized scroll state. The only production caller is `GitHubChanges` in this same file.
- `src/explorer/changes_explorer.public.tsx`: deleted after moving the sole canonical implementation. No second Public operation remains coordinating the review snapshot, and no duplicate implementation was introduced.

Removed original narrow signature: `SOURCE_ROLE_BOUNDARY`, `plugins/github/src/changes/changes.public.tsx → plugins/github/src/explorer/changes_explorer.public.tsx`, import `../explorer/changes_explorer.public.js`.

## Accepted group 3: contract for lazy changes-view component

- New `src/changes/changes.contract.ts` declares the actual `GitHubChangesProps` using the existing `ExplorerClient` and `GitOverviewSummary` declaration contracts.
- `src/changes/changes.public.tsx` implements `GitHubChanges(props: GitHubChangesProps)`, preserving the same props and runtime identity.
- `src/panel/panel_view.public.tsx` types its lazily mounted component as `ComponentType<GitHubChangesProps>` rather than importing the implementation type with `typeof import("../changes/changes.public.js").GitHubChanges`.

Removed original narrow signature: `SOURCE_ROLE_BOUNDARY`, `plugins/github/src/panel/panel_view.public.tsx → plugins/github/src/changes/changes.public.tsx`, **kind `import-type`**. Crucially, the separately counted `dynamic-import` to the changes module stays unchanged to keep the first-paint bundle small and the heavy diff/UI lazily loaded. The contract is declaration-only; no runtime alias, barrel or transitive hidden dependency was introduced.

## Validation

| Command/check | Result |
| --- | --- |
| `npm --prefix plugins/github run typecheck` | **PASS** after each accepted cluster |
| `npm --prefix plugins/github run build` | **PASS**; esbuild first paint, React/Pierre split and stylesheet checks pass |
| Focused changes, Overview, panel, error banner, icons, split, tree tests | **23 PASS / 0 FAIL** after final change |
| `npm --prefix plugins/github run test:overview` | **1 PASS / 0 FAIL**; actual RPC Git→Git→non-Git→Git switch test |
| Full `npm --prefix plugins/github test` | **44 PASS / 4 FAIL**, all 48 tests, both before and after final contract extraction |
| Root `npm run verify:quick` | **17/17 PASS**, guardrails **28/28 PASS** |
| `git diff --check` (changed source) | **PASS** |
| Frozen exact narrow / broad strict semantic multisets | **0 NEW globally** at each accepted checkpoint |

The four full-suite failures are source-anchored to **foreign currently changed/missing fixtures** and are outside the accepted modifications: two `tests/background.test.ts` cases read a now-missing `package/chat-workspace/src/presentation/chat_container/theme.css`; one `tests/embedded_layout.test.ts` expects a literal assignment in `host/renderer/src/view_contributions.owner.ts` that now includes `tabMode`; another `tests/embedded_layout.test.ts` reads missing `package/chat-workspace/src/presentation/navigation/split_layout.css`. No test was changed, and neither Host nor Chat Workspace sources were modified. The GitHub-specific functional suites and real repository tests passed.

## Reverted trial (not counted)

Initially tried importing the canonical `panel_view.public.tsx` directly from `panel/main.tsx` and `panel/embedded.runtime.tsx` in place of `panel_view.tsx`. The checker classifies both launchers as `leaf`, so these produced two **NEW** `SOURCE_ROLE_BOUNDARY` findings targeting the Public module. Both imports were immediately reverted to `./panel_view.js`; full audit after revert and later accepted groups confirmed zero new findings. No role-suffix rename or executable entrypoint relocation was attempted.

## Thirteen original owner findings retained

The remaining edges represent real dependencies with source-path identity or state/lifecycle constraints:

| Group | Original edges and blocker |
| --- | --- |
| Renderer errors | `panel/client.ts → error_state.ts` and `panel/error_banner.tsx → error_state.ts` share **one canonical mutable notification queue** with deduplication, timers, subscriptions, preserved six-field `HHError` causes and explicit close controls. Both paths are exercised in `panel.test.tsx` and `error-banner.test.tsx`. Simply moving state to a `.shared_leaf` and leaving a proxy reexport would be a suffix-only/fake facade change; splitting the queue or injecting callbacks would break direct caller semantics. |
| Runtime entry / heavy panel | `panel/main.tsx → panel_view.tsx`, `panel/embedded.runtime.tsx → panel_view.tsx`, and `panel/panel_view.tsx → panel_view.public.tsx`. Existing standalone/Host loaders and source paths require `GitPanel`; direct Public import was measured and reverted due new violations. A safe fix needs coordinated entrypoint ownership and bundler/test path migration. |
| Lazy changes component | `panel/panel_view.public.tsx → changes/changes.public.tsx` dynamic import. This is essential first-paint code splitting and the 512 KiB runtime startup build limit. Static import or opaque loader is not a valid elimination. |
| Tree, diff, and demo compositions | `changes/changes.public.tsx → explorer/tree.public.tsx` and `→ diff/diff.public.tsx`; `split_layout.public.tsx → explorer/tree.public.tsx` and `→ diff/diff.public.tsx`. These are canonical, independently stateful UI views. Moving the same imports into another Public merely to reduce the counter would hide dependency rather than repair ownership; copying them would duplicate virtualization and diff state. |
| Plugin / repo owner | `panel/plugin.public.ts → repository/directory.public.ts`: plugin-owned panel instances compose an open repository with bounded async reads, native Git stats and watcher cleanup; replacing direct ownership with a fake leaf breaks session and close sequencing. |
| Icons SDK | `explorer/fileIcons/vscodeIcons.ts → package/file-explorer-icons/vscodeIcons.ts`: original private source delegates to the single separately packaged icon resolver used by both tree and diff. Migrating to the exported package API would require an explicit plugin package dependency and built SDK artifact/consumer lock verification, coordinated with that package's owner. Reimplementing icons in GitHub would duplicate the canonical SDK and assets. |
| Embedded language | `panel/embedded.ts → package/desktop_protocol/src/plugin_language.public.ts`: Host plugin-language integration is a defined cross-owner public protocol; retaining existing renderer language behavior needs a coordinated packaged contract migration. |

These thirteen remain counted. Further work requires genuine owner/API redesign preserving source-pinned tests, bundled startup timing, real Git paths and mutable state. This worker did not create wrappers, aliases, dynamic import indirection or role naming changes to artificially lower the audit count.

**Contribution to the current additional-100 goal: exactly three newly removed frozen GitHub direct edges.**
