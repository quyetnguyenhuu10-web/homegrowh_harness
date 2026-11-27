# Overview implementation verification

## Scope / ownership

- Host popup and action: `host/renderer/src/overview_panel.owner.ts`, `overview_panel.css`.
- Integration: `desktop_preload.public.ts`, `extension_workspace.owner.ts`, `view_contributions.owner.ts`.
- Contract and TOML validator: `package/desktop_protocol/src/protocol.public.ts`, `host/desktop/src/extension_catalog.owner.ts`, `configs/extension.toml`.
- Workspace grants a DOM anchor: `package/chat-workspace/src/presentation/chat_container/container.public.tsx`, `package/chat-workspace/src/ui/transport.ts`.
- Git publishes existing results: `plugins/github/src/changes/changes.public.tsx`, `src/panel/{client.ts,embedded.ts,embedded.runtime.tsx,panel_view.tsx}`.
- Tests: Host `overview-catalog.test.ts`, `overview-panel.browser.cjs`, `git-overview.browser.cjs`; Git `overview-rpc.test.mjs`, updated `embedded_layout.test.ts` contract assertions.
- Test commands in Host/Git package.json. Host dev dependency `happy-dom` and corresponding package lock only; no new runtime dependency.

The Active Repository Buffer implementation, Session V2, backend Git service,
watcher implementation, plugin.json lifecycle, and the existing `retain`
registration were not changed by this implementation. Summary presentation is
attached to the existing view record, not an independently registered lifetime.
Changes unrelated to this task already existed in the working tree and were kept.

## Executed commands and observed results

| Command | Result |
| --- | --- |
| `npm --prefix host/desktop run build:js` | PASS, twice; builds Host main/preload, workspace renderer/backend and configured extension bundles |
| `npm --prefix plugins/github run build` | PASS |
| Host and Git `npm run typecheck` | PASS |
| `npm --prefix host/desktop run test:overview` | PASS: two DOM-emulator integration fixtures + TOML contract test |
| `node --test plugins/github/tests/overview-rpc.test.mjs` | PASS: real Git CLI/data server, all selected scopes/commit, refresh and Git -> Git -> non-Git -> Git using one instance |
| `bun test host/desktop/test/overview-catalog.test.ts plugins/github/tests/embedded_layout.test.ts plugins/github/tests/panel.test.tsx` | 9 PASS, 0 FAIL |
| `npm run verify:quick` | PASS 9/9, including architecture, contracts and syntax lint |
| `npm run verify:semantic` | 29/31 checks PASS; failures detailed below |
| `npm --prefix plugins/github test` (final run) | 34 PASS, 9 FAIL: all failures observed in cleanup `rm` with EACCES under Bun/Windows; includes new RPC test, which passes when run with its designated Node runner |
| Existing catalog/reuse suite | 8 PASS, 1 FAIL (includes Overview/embedded tests): shipped ChatGPT expectation still says src/index.mjs while current TOML says dist/src/index.js |
| `node host/desktop/test/overview-panel.browser.cjs` | BLOCKED: Electron exits before executing fixture, status 2147483651 / 0x80000003; existing multi-retain Chromium test has same launch failure |

Semantic failures were outside the changed feature:

1. MCP contract test cannot find an expected MCP schema in current tool definitions.
2. CLI credential integration returns system_error rather than success in this environment.

The feature-specific DOM tests exercise actual production owners/React components;
only costly diff/tree rendering leaves and transport timing are mocked in the
React fixture. The separate real Git RPC test validates the actual diff totals.
DOM-emulator PASS is **not** a real Chromium geometry/pixel/screenshot PASS.

## Covered behavior

- Overview anchor is immediately before Right Panel in DOM; Host creates the
  button and popup, handles toggle, Escape, outside click, focus and resize.
- Generic declared contributions, diff formatting `+225,155 -30,637`, safe text,
  invalid summaries, uninstalled/not-ready states and catalog changes.
- Overview click uses the existing workspace activation; pane collapse/park/
  restore does not open another backend or remount a retained view.
- Dispose/uninstall removes summaries; callbacks from disposed views cannot
  republish. Other extension contributions keep working.
- Branch/base, staged/unstaged, selected commit, explicit same-selection refresh,
  watcher-driven refresh, backend disconnect and subsequent valid refresh.
- Same-repository chat change does not cause a new repository switch.
- Git repository changes, non-Git status and recovery, rapid repository changes,
  late previous-scope/repository diff results; exactly one buffer subscription.

## Remaining acceptance limits

- A not-yet-opened extension is reported as not ready. Overview deliberately does
  not silently start another view/service or change retain/dispose policy. Git
  summary and non-Git identification become available after the existing Git
  extension's first normal activation, then stay live while its view is retained.
- The popup matches the reference surface/positioning intent but only exposes
  real installed contributions and Extensions. Review/Files/Terminal/Background
  Tasks are not invented placeholder actions or fake task counts; these need
  corresponding real contribution contracts/activation APIs before being shown.
- Real Electron UI/pixel verification and a live application extension deploy
  have not succeeded in this environment. No claim of all acceptance criteria
  being complete or all repository suites passing is made.
- `npm audit` reports one high-severity existing Electron dev dependency; no
  Electron version change or force-fix was made. Production-only audit is clean.
