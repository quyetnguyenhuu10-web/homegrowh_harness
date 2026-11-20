# Sidebar feature verification

## Passed

- `npm run verify:quick`: 16/16 checks, both before and after implementation.
- Host, Chat Workspace composition and Chat Workspace plugin TypeScript checks.
- `npm --prefix host/desktop run build:js` and `npm run chat:build`.
- Chat Client SDK: 26 tests including packed offline consumer.
- Selected Host/navigation/transport/backend-opening regressions: 16 tests,
  170 assertions. Includes release ownership/idempotence and late hydration after X.
- `node package/chat-workspace/tests/sidebar-renderer.browser.cjs --dom-only`:
  real production renderer, SDKs and generic Host tabs; retained drafts and primary
  composer, pending Send receipt across X, fresh reopen and one SSE connection.
- Host syntax/type-aware lint reports zero findings. Added production contracts
  and page owner imports introduce no source-boundary diagnostic. No lint baseline
  or checker was edited.

## Not globally green

- Full `verify:semantic` was run. It is not PASS: repository-wide failures include
  existing CLI/Session Runtime lint diagnostics, TUI buffer splice type mismatch,
  legacy MCP source-string expectation, native/persistence capabilities and packed
  consumers that cannot resolve dependencies offline. See retained command logs.
- Type-aware lint outside this feature still reports four diagnostics: two unsafe
  assertions in CLI `session-runner-response.shared_leaf.ts` and two unnecessary
  assertions in Session Runtime `commands.ts`. These sources were not edited by
  the sidebar feature. The same four were present in the first semantic run.
- Strict source audit remains failing on repository-wide existing debt; this is
  not presented as a clean global source gate.
- The two active-native-backend sidebar tests execute the view-release/no-cancel
  assertions, but fail during fixture shutdown when the journal calls `link()`
  and receives `EPERM` in this sandbox. This error is not suppressed or skipped.
- Real Electron/Chromium fixture launch terminates with Windows exit code
  `-2147483645` here. DOM lifecycle coverage passes; actual Chromium rendering and
  geometry still need the ordinary supported Desktop test environment.
- Full dependency installation hit disabled network/missing npm cache entries.
  Local SDK builds were packed and installed as artifacts for the relevant
  consumers; no source junctions, dependency aliases or permission bypass were
  introduced. This does not claim a successful clean network installation.

Raw logs are retained in `.verify-audit/sidebar-feature/` for this workspace.


## Follow-up: exclusive main/sidebar presentation

Only Chat Workspace application composition was changed: the shared page contract,
its synchronous presentation claims and the production-renderer regression fixture.
Host, SDK runtime and backend/wire protocols are unchanged.

- Current-main -> sidebar and open-sidebar -> main are both rejected with a
  six-field `chat_workspace/open_conversation/state_error` banner explaining how
  to release the occupied surface. No automatic move, native cancel or Session
  close is performed.
- Hidden sidebar tabs, history navigation, same-tick open/select and close/select
  are covered. Rejected SDK selection is restored without a viewport reset.
- Production DOM fixture PASS, including both banners, release on X, retained
  drafts and the existing pending-Send-across-X behavior.
- Chat Workspace/plugin typechecks and desktop build PASS; three selected
  navigation/transport/Host page tests PASS (23 assertions).
- `verify:quick`: 16/16 PASS. `verify:semantic`: 49/59, remaining failures outside
  this follow-up include existing lint/type/source expectations and environment
  capabilities/offline package consumers. It is not a global semantic PASS.
- Read-only source diagnostic comparison before/after: 1060 -> 1060, **0 new**
  findings after normalizing shifted line numbers. Type-aware lint has the same
  four preexisting CLI/Session Runtime findings. No checker/baseline was changed.

Follow-up raw logs/snapshots: `.verify-audit/sidebar-exclusive/`.
