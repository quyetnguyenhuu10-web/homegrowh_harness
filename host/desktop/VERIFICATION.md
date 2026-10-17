# Desktop verification — 2026-10-17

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
