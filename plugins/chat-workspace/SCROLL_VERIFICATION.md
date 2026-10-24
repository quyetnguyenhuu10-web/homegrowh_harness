# Chat scroll verification

## Native wheel follow-up — 2026-10-19

The viewport size cache belongs to `transcript_layout`. Initial/structural
layout and viewport/content ResizeObserver entries refresh it. Wheel, scroll
and Page Up/Down consume cached dimensions; retained token commits do not
force a second viewport measurement before the token-height microtask.

Anchor restoration now writes `scrollTop` only when the measured natural-flow
anchor moved. Growing a tail below the reader no longer reassigns an unchanged
scroll position and interrupts Chromium's native wheel/trackpad motion.
Structural paging still restores its captured anchor. Resize, sticky User,
collapse/reopen, bottom following, row identity and cleanup contracts pass.

The Electron fixture now includes 11 rows and 72 native Chromium wheel inputs,
both idle and while streaming. It asserts real scroll travel, no idle snapshot
publication, no idle viewport size reads, no scroll writes while the reader
scrolls above a growing tail, and bounded streaming viewport measurements.

| Same short-conversation input | Before | After |
| --- | ---: | ---: |
| Idle `scrollHeight` + `clientHeight` reads | 210 | 0 |
| Streaming `scrollHeight` + `clientHeight` reads | 646 | 120 |
| Streaming `scrollTop` writes competing with native input | 215 | 0 |
| Idle render-buffer snapshots | 0 | 0 |

Before artifacts: `.verify-audit/stream-scroll-TSgE7Q`; after artifacts:
`.verify-audit/stream-scroll-WuIfQR`. CPU profiles and frame timings are saved,
but these software-rendered samples do not establish a universal FPS gain.

The complete UI owner suite currently reports 191 passes and four unrelated
failures outside the scroll changes: two MCP HTTP fixture/transport failures,
the Host panel test referencing missing `panel_divider.owner.ts`, and the older
SSR navigation expectation in `ui-contract.test.ts`. Their tests and the
architecture/checker baselines have not been changed to conceal the failures.

## Earlier agent-loop measurements — 2026-10-18

The UI keeps accepting buffer mutations synchronously. Retained-row updates
paint at most once per animation frame; inserts, user echoes, page responses
and banners keep their immediate path. IDs, DB, Host wire and Session lifecycle
contracts are unchanged.

`useChatScrollController` owns one `transcript_layout` observer and DOM registry
shared by anchor restoration and sticky Users. Its deterministic
`transcript_geometry` index stores natural-flow row heights and prefix offsets.
ResizeObserver updates only the affected suffix; a growing tail reuses the
historical prefix and User positions. Scroll, restore and sticky lookup use
cached numbers with no row coordinate reads. `ChatContainer` updates only the
sticky displacement that changed, retaining the original User DOM node.

New DOM nodes are measured once at commit. Structural changes also invalidate
retained neighbors whose sibling selectors change their padding; this avoids a
16px stale-height race before ResizeObserver runs. Padding, borders, gaps and
viewport resizing update the index, while removed nodes are unobserved. These
setup/page/resize measurements are distinct from the steady streaming/scroll
path. This is exact measured geometry, not estimated-height virtualization.

The hook retains pending-paint cancellation, paging intent and pinned-bottom
ownership. `ChatContainer` owns the scoped token height batch: read heights,
then write floors before paint. Unmount disconnects the observer, releases DOM
bindings, cancels frame work and invalidates the height microtask. Expanded
thinking alone owns its token floor. Domain ownership and errors are unchanged.

`ChatComposer` no longer rerenders for retained transcript updates and has a
stable empty context snapshot. The old fallback returned a new snapshot on every
read, causing React's maximum-update-depth failure for callers without context
data. FlowToken now receives individual Markdown blocks from the existing full
Markdown parser. Equal block HTML retains its component/DOM; later reference
definitions can still update earlier blocks. Markdown safety rules and the
400ms token fade remain unchanged.

Rapid collapse/reopen can clamp the viewport before the browser emits scroll.
The UI preserves bottom-following for that observed disclosure position; wheel,
pointer, Page Up/Down or a different scroll position cancels the pending restore.
ResizeObserver updates the programmatic scroll cursor before the next input.

## Real Electron measurements

Run `npm --prefix plugins/chat-workspace run test:stream-scroll`. It builds an isolated
production renderer, uses 240 mixed rows and sends 820 reply/thinking/tool buffer
notifications per case. It exercises pinned-bottom and simultaneous manual
scrolling, plus paging, collapse, late Markdown references and the empty-context
composer. It calls no model and opens no user DB. `-- --profile` also saves CPU
profiles. The runner destroys only its own window/process.

| Same workload | Original | First optimization | Cached geometry |
| --- | ---: | ---: | ---: |
| Row rectangles read, pinned | 279,560 | 0 | 0 |
| Row rectangles read, manual scroll | 174,515 | 3,910 | **0** |
| Row offsetHeight reads, pinned | 76,560 | 0 | 0 |
| Viewport/content rectangles, steady stream and scroll | untracked | untracked | 0 |
| Row offsetTop / getClientRects reads | untracked | untracked | 0 |
| JS CPU seconds, pinned | 3.059 | 0.814 | 0.656 |
| JS CPU seconds, manual scroll | 2.650 | 0.872 | 0.619 |
| Frame gap p95, manual scroll | 33.4ms | 16.8ms | 16.7ms |
| UI snapshots from 820 notifications | per-notification path | 153 / 145 | 147 / 141 |

Before artifacts: `.verify-audit/stream-scroll-7cqsBU`. After artifacts:
`.verify-audit/stream-scroll-LN64Gh` (first optimization) and
`.verify-audit/stream-scroll-Cy9Omc` (cached geometry). These are observed runs with offscreen
software rendering and instrumentation, not a universal FPS guarantee. The
regression gates now reject any row rectangle, offsetHeight, offsetTop or
getClientRects read during streaming/manual scroll. They also bound snapshots;
wall-clock timings are reported without a hardware-dependent pass threshold.

## Checks

- UI TypeScript and 162 owner tests pass, including 1,500 geometry/reference cases.
- Strict type-aware lint of changed production files passes.
- Real Electron scroll/paging/Markdown/composer regression passes, including
  rapid collapse/reopen before the next browser scroll event.
- Real Electron also verifies viewport resize/reflow, row growth/shrink with
  unchanged total content height, native sticky threshold/12px collision,
  forward/backward scroll jumps, and frame/observer cleanup on unmount.
- Native Session chat regression passes stable user/thinking/reply DOM and IDs,
  pause on manual scroll, resume at bottom, thinking collapse and final data.
- Native Terminal regression passes stream before/after Send, same row/DOM,
  visible output, matching finish and SQLite persistence.
- Root quick verification: 7/7.
- Root semantic verification: 17/18 outside the restricted sandbox. Secret scan
  cannot open `lib/account_sandbox/tests/run_codex_elevated.ps1` (`UNKNOWN`,
  errno -4094). The other gates pass, including the full TUI and Host CLI suites.
  No checker, baseline, permissions or
  unrelated fixture was changed to hide these failures.
