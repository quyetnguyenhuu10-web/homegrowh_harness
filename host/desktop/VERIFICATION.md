# Desktop verification — 2026-10-18

## Production extension layout regression — 2026-10-21

After moving the extension layout into the production Host, use the production
shell and plugin contracts as the test authority:

```powershell
bun test plugins/github/tests/embedded_layout.test.ts
bun test host/desktop/test/extension-catalog.test.ts host/desktop/test/extension-runtime.test.ts
npm --prefix host/desktop run typecheck
npm --prefix host/desktop run build:js
node host/desktop/test/chat-workspace.e2e.mjs --git
```

The Git layout test reads the `src/desktop_preload.public.ts` Electron entrypoint,
`src/view_contributions.owner.ts`, `src/extension_workspace.owner.ts`,
`src/panel_layout.css` and the Git embedded view/CSS. It checks the generic
Host-owned right-panel outlet, plugin-owned toolbar/diff/tree DOM, mount/dispose
contract and all three splitter styles. The Electron Git E2E checks the actual
extension rail icon, mounting, repository diff and view continuity.

The historical test totals below describe the earlier verification snapshots;
they are not results for this migration.

Agent-loop scroll follow-up: see [UI scroll verification](../../plugins/chat-workspace/SCROLL_VERIFICATION.md).
The final clean bundles pass native chat and Terminal regressions, UI startup
and model menu fixtures, UI TypeScript, 162 UI tests and scoped strict lint.
The shared measured-geometry index reduces the previous 3,910 steady-scroll row
rectangle reads to zero, with exact resize/paging anchors and observer cleanup.

## Startup, layout and model popup

| Check | Result |
| --- | --- |
| UI TypeScript / scoped Desktop production TypeScript | PASS |
| UI owner suite / Desktop owner suite | 149 PASS / 17 PASS |
| Electron progressive startup, late history/model data and unchanged row/navigation DOM | PASS |
| Late CSS and resize viewport bounds | PASS; root top 32px, bottom equals viewport |
| Old root height rule | Reproduced and rejected 32px clipping |
| Missing lazy chat module | PASS; original HHError retained, neighboring navigation usable |
| Electron model popup | PASS; skeleton in first frame, late caller catalog, 1,200 models, same menu/input DOM and dimensions |
| Popup reopening, loaded-empty, Escape/outside while pending and cancelled deferred work | PASS |
| Native startup / close during startup | PASS |
| Electron + native Session + loopback SSE | PASS; stable user/thinking/reply rows and pinned/unpinned streaming scroll |
| Native Terminal + Hub/workers + SQLite + Electron | PASS; output before/after Send, stable row/DOM and matching finish |
| Electron clipboard | PASS; original banner error copied intact |
| UI split build / Desktop `build:js` | PASS |
| Scoped changed production components' strict type-aware lint / diff whitespace | PASS |
| Root `verify:quick` | 7/7 PASS |
| Root `verify:semantic` outside the restricted sandbox | 17/18; secret scanner fails opening `lib/account_sandbox/tests/run_codex_elevated.ps1` with OS `UNKNOWN`, errno -4094 |
| Full Desktop typecheck | Two existing owner-test type errors, detailed below |

Full Desktop typecheck reports `test/display-projection.test.ts:151` accessing
`payload` without narrowing `ChatRenderItem`, and `test/indexed-paging.test.ts:27`
passing neutral wire tool mutations to the UI's narrower tool union. Production
sources typecheck separately. These test/protocol types and checker baselines
were not loosened to conceal the errors. The semantic run's other 17 checks,
including native credential regression and type-aware lint, passed.

UI owns the placeholders, popup open/deferred-paint state and cancellation of
its animation frames. The caller owns catalog/readiness/history data; no fake
render rows are inserted. Main loads the independent UI page before config and
native Hub/backend initialization, fences early requests and retains native
resource cleanup ownership. Error boundaries preserve six-field HHError data.
Existing wire, Session, DB and row-ID contracts are unchanged; UI 0.3 adds only
optional presentation flags and lazy/skeleton exports.

The isolated Electron regressions live in
`plugins/chat-workspace/test/desktop_startup/`; run Chat Workspace `test:startup` (also `-- --fail-chat`
or `-- --old-viewport`) and `test:model-menu`. They use test profiles under
`.verify-audit`, no paid model and no user DB. Native chat/Terminal tests use a
loopback fixture and erase their unique synthetic credential. Representative
artifacts: `desktop-startup-I91UnJ` (model skeleton), `desktop-startup-VeKVeF`
(startup/viewport), `desktop-native-b17kXF` (chat) and `desktop-native-Xozx7e`
(Terminal). The already-open user app was not forcibly reloaded.

## Previous verification — 2026-10-17

Verified in the current Windows checkout:

| Check | Result |
| --- | --- |
| Desktop/UI TypeScript checks | PASS |
| Desktop boundary, native lock, Send/DB/UI and paging tests | 8 PASS |
| UI suite | 116 PASS |
| Tool-status runtime tests | 13 PASS |
| Lean kernel audit and runtime/reference differential cases | 465 PASS |
| Dispatcher SQLite/worker tests, including image live + fresh restore and run-scoped native ownership | 16 PASS, plus 1 real UI integration test |
| Session API 22/26 through actual Plugin Loader | 2 PASS |
| Real Electron clipboard button | PASS, raw error preserved |
| Real Electron + native Session + loopback SSE model | PASS, one model request |
| Real native Terminal -> shared Hub/workers -> SQLite -> Electron | PASS, three model requests |
| Native executable rebuilt with Desktop delta forwarding | PASS |
| Host/dependencies and independent UI build (`build:js`) | PASS |
| Latest combined native-first build | BLOCKED: running Desktop holds `job_owner.exe` (LNK1104) |
| Architecture/import ownership checks | PASS |
| Scoped diff whitespace and changed Host files' lint | PASS |

The native Electron test verifies immediate user rendering, unchanged user/
thinking/reply DOM nodes and IDs, one user/reply row, sidebar activity, live
thinking collapse/reopen, monotonic height scoped to live content, suspended
following while scrolled up, and following resumed at the bottom. It uses
isolated config/DB/profile directories under `.verify-audit` and erases its
unique synthetic credential. It does not call a paid model or run Computer Use.

The native Terminal fixture keeps a real PTY open across Send completion. It
verifies output while the model is active and afterwards, stable tool row/DOM,
visible xterm output, matching command completion and both output stages in the
owning SQLite database. Dispatcher owner tests also cover hidden conversations,
PTY before/after result, final ACK loss and Run/Write links to the same command.

A deterministic paging regression failed before the fix: an older-page read
overlapping a fresh live row incorrectly left the tail and hid that row. The fix
keeps accepting buffered live rows when the read trims nothing. UI still owns
row diff and scroll position; the wire and database contracts are unchanged.

Image tests persist the original tool result `input_text`/`input_image` parts,
create a new dispatcher, and verify both restored browser sources are identical
to live sources. No database rewrite, asset-file read or URL refetch is used.

Repository-wide gates remain incomplete:

- `npm run verify:quick`: **6/7**. Existing TUI Computer Use `no-control-regex`.
- `npm run verify:semantic`: **15/18**. TUI syntax/type-aware lint and the Host
  CLI V2 credential regression test fail outside the Desktop changes.
- Full Session API V2 owner suite: 21 pass, 2 fail, 2 skip. Failures are the
  existing credential test and the standard-tool catalog assertion (14 vs 16).
  The new API 22/26 schema regression tests pass through the real loader.
- A broader strict lint audit of the dispatcher and older Desktop tests reports
  existing unbound-method/unsafe-value/Promise and test diagnostics. The changed
  Host, terminal verifier and E2E script pass their scoped checks; no lint rule
  or baseline was changed.
- Close Desktop before a full native rebuild: its live Job Object launcher
  holds `executable/job_owner.exe`. The earlier native rebuild and both real
  Electron fixtures use the updated executable; the latest combined rebuild
  cannot finish while that running window holds the file.

Full logs are in the ignored `.verify-audit/desktop-*.log` files. No checker,
baseline or unrelated failing test was disabled to obtain these results.
