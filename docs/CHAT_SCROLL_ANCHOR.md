# Stable transcript position across history pages

## Scope and ownership

`package/chat-ui-react/src/presentation/chat_container/scroll_controller.ts`
owns presentation scroll intent. Backend paging retains the 120-row page /
240-row mounted-window policy. History page results are now returned as
correlated HTTP responses; unrelated Session/stream events still use SSE.

## Source research

These are the source versions inspected, rather than links to moving branches:

| Project     | Source                                                                                                                                                                                                                                                                                   | Relevant idea                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Element Web | [ScrollPanel.tsx](https://github.com/element-hq/element-web/blob/314f3662ca742516be1e550737bc60e1ba03056e/apps/web/src/components/structures/ScrollPanel.tsx), [scrolling.md](https://github.com/element-hq/element-web/blob/314f3662ca742516be1e550737bc60e1ba03056e/docs/scrolling.md) | Stable content token plus pixel offset; bottom-following is a distinct state.                                                             |
| Zulip       | [message_list_view.ts](https://github.com/zulip/zulip/blob/8572aca4bc95ab9109b0aee72a8e8e43390ed156/web/src/message_list_view.ts#L1348-L1503), [message_scroll_state.ts](https://github.com/zulip/zulip/blob/8572aca4bc95ab9109b0aee72a8e8e43390ed156/web/src/message_scroll_state.ts)   | Save a message's viewport coordinate around insertion; distinguish programmatic scrolling from user input.                                |
| Mastodon    | [scrollable_list/index.jsx](https://github.com/mastodon/mastodon/blob/559688e153ce3a50b26e327bfe488743da99f3dc/app/javascript/mastodon/components/scrollable_list/index.jsx#L222-L240)                                                                                                   | Use React's before-mutation snapshot lifecycle. Its total-height compensation is not sufficient for this transcript's two-sided trimming. |

The implementation here is independently written for this repository. No
third-party implementation was copied, vendored or added as a dependency;
upstream licenses continue to apply to their respective source code.

## Algorithm

1. A page notification records an intent, not a pixel snapshot. React can delay
   or batch rendering while the user continues scrolling. A live change in the
   same pending commit must not replace the page intent; explicit local Send
   retains its existing bottom-follow behavior.
2. `TranscriptCommitBoundary` uses `getSnapshotBeforeUpdate` to capture the OLD
   DOM immediately before mutation. It renders children without an extra DOM
   element. `componentDidUpdate` hands the snapshot to the ancestor controller
   before that controller's layout effect restores the NEW DOM.
3. Capture stable top-level row IDs and their offsets from the viewport's inner
   top edge. Prioritize visible rows; if trimming removes the first one, use the
   next retained candidate. If none survives, do not fabricate an array-index
   anchor. Grouped tools use their existing top-level group row identity.
4. After the new row bindings/geometry are synchronized and the optional
   monotonic height floor is reset/captured, compensate the retained row:

   ```text
   target = currentScrollTop + currentRowOffset - savedRowOffset
   ```

   Clamp at physical scroll limits. Do not compensate by total `scrollHeight`:
   prepending above and trimming below can have equal total height but still
   move all visible content.
5. Retain this page anchor for late ResizeObserver reflows (wrapping, fonts,
   images, disclosure changes). Read the retained row's actual DOM position so
   delayed cached measurements cannot undo a correct page restoration.
6. Match synthetic scroll notifications against the actual applied coordinate,
   including duplicate notifications. A no-op write must not arm a generic
   "ignore next event" flag. Explicit wheel, pointer and paging-key input clears
   the correction and page anchor; actual movement to another coordinate also
   resumes normal scroll handling.

Ordinary wheel/scroll and non-page streaming keep using cached geometry; this
change does not add row layout reads to those hot paths. Native CSS anchoring
remains disabled (`overflow-anchor: none`) to avoid a second correction owner.
The boundary latch and receipt/commit lifecycle are owned by one correlated
page transaction; only a matching DOM commit releases its backend request.

## Regression coverage

- `plugins/chat-workspace/test/page-anchor.test.ts`: prepend with opposite trim,
  newer-page trim at fractional offsets, removed-primary fallback, equal-total
  resize, physical clamping and duplicate/no-op scroll notification handling.
- `plugins/chat-workspace/test/transcript-commit.test.ts`: lifecycle snapshot
  timing, unchanged row identity, absent snapshots and no wrapper. These unit
  tests exercise the boundary callbacks; they do not replace a real React DOM
  lifecycle test.
- `plugins/chat-workspace/test/stream_scroll/fixture.tsx`: actual React page
  commits, opposite trimming, a delayed transition with user movement and a
  live append before commit, late resize, disclosure, Markdown and cleanup.
  Existing browser performance/assertion budgets are not relaxed.
- `host/desktop/test/scroll-paging-gesture.browser.cjs`: real 4,000-row source,
  one page per boundary, repeated older pages, wheel bursts and newer trimming.

Run the pure tests with Bun and the UI TypeScript check, then the existing
`npm --prefix plugins/chat-workspace run test:stream-scroll` browser suite.
For the demo paging suite, first build with
`npm --prefix plugins/chat-workspace run build`, then run
`node host/desktop/test/scroll-paging-gesture.browser.cjs`.
Browser execution failures are not evidence that DOM/lifecycle assertions pass;
report them separately without disabling sandbox enforcement.

## Renderer bottom following and reliable boundary paging (November 6, 2026)

The React ChatContainer no longer invokes a separate scroll-to-bottom callback
on Send. The controller checks actual DOM position before commit, preserves
the old visible row ID and viewport offset, and restores it after prepend/trim
and ResizeObserver changes. A new conversation follows its live tail only
until real reader input takes over.

A page is requested only on genuine physical edge entry, measured from the
current DOM (within 2 CSS pixels for Chromium fractional rounding), or on
an explicit wheel/key/scrollbar input already at that edge. No near-edge
prefetch or stale delta heuristic is involved. Native scroll correction
events do not create false page requests. Nested Markdown/tool panes scroll
independently until they reach their own edge; terminal scrollback stays
independent.

Each request is an auditable transaction:

1. **requested**: send requestId, direction, originating gesture and mounted
   boundary ID.
2. **delayed**: after 12 seconds without a receipt, display a slow-response
   state but do not silently retry or release an in-flight backend cursor.
3. **received**: the HTTP response carries the actual batch mutation.
   Verify its request ID, direction and active view before applying it once.
   There is no separate SSE page-completion event.
4. **committed**: React restores the visible row offset and only then releases
   the request lock; successful empty pages also commit.
5. **rejected**: display an error and a working retry action. Stale responses
   cannot modify the next conversation.

The transcript region exposes data-page-phase, data-page-request-id,
data-page-direction, data-page-origin and data-page-boundary. Structured
[chat-page] console logs expose the same transitions. The loading surface
is absolutely positioned outside the scrolling content and never shifts
the transcript geometry.

## Free scrolling with single-flight page requests

Loading or committing a history page never blocks wheel, keyboard, touch or
scrollbar input. The reader may reverse direction immediately; native scroll
movement is not rolled back to a request-time scrollTop.

page_wheel_gate.ts only deduplicates page requests from the same gesture.
The 260 ms quiet-gesture check never delays scrolling or releases an active
transaction. Entering the page interior ends the previous boundary gesture;
continuous wheel traversal can request the next page at either physical end.
A matching receipt enters setup, not success: after descendant layout effects,
a layout frame refreshes every mounted row, viewport bounds and the retained
anchor before publishing committed. Cleanup cancels pending setup work.

Capture the latest visible row and offset immediately before DOM mutation,
not at dispatch, and restore it on prepend/trim. Reader movement clears the
old anchor and invalidates deferred correction. Late geometry changes keep
the new resting anchor. Initial history readiness also respects reader input.

The gate does not automatically request another page after completion.
The reader must deliberately scroll again.

## Input ownership and grouped-history restoration

The transcript's native wheel listener owns movement and its direction together.
React ToolGroup handlers may stop delegated bubbling; that must not suppress
outer input intent after the native listener has already moved the viewport.
Only wheel/key/pointer direction authorizes a page request. Anchor correction,
resize and scrollend are bookkeeping, never new pagination intent.

An advanced boundary accepts continued input immediately after setup. The
quiet-gesture guard applies only to empty/unchanged receipts, not to each new
window in a continuous history traversal.

Before mutation, capture visible tool-row IDs and offsets inside bounded tool
groups as well as the outer transcript anchor. A group can remount when its
first row changes. Restore its retained tool through the addressed
`hh-tool-group-restore` DOM event; that group's follower owns both scrollTop
and follow state. No global listener or backend state is involved. Both loading
indicators overlay content: they never add/remove artificial scroll height.

## Scrollbar-only history input

The browser still paints the existing thin scrollbar. A transparent sibling
hit surface over its gutter captures the thumb pointer so Chromium cannot keep
an obsolete absolute drag origin after a page/anchor correction. Relative
pointer deltas use the current measured range; wheel over this surface routes
to the same native wheel owner. The surface is inactive when content fits.
A drag begins its own reader intent and never needs a wheel event to unpin or
clear an older page anchor. Capture, cancel/lost capture and unmount cleanup
belong to `scrollbar_input.ts`. Keyboard scrolling remains on the focusable
native viewport, and track clicks retain page-up/page-down movement.

`npm --prefix plugins/chat-workspace run test:history-scrollbar` sends real
Chromium mouse press/move/release on the scrollbar hit area, with no wheel or
programmatic scrollTop in the driver. It traverses 4,000 rows both ways,
releasing before a response or holding/continuing across it at 0/300 ms delay.
It checks visible row order, wrong-direction requests, actual endpoints and
idle release/scrollend, and saves a separate report for every invocation.

## Focused verification

- plugins/chat-workspace/test/page-anchor.test.ts: stable row-offset recovery
  across prepend/trim, resizing and removed primary anchors.
- plugins/chat-workspace/test/page-transaction.test.ts: one in-flight request,
  stale receipt isolation, DOM-commit acknowledgement and rejection.
- plugins/chat-workspace/test/paging-rpc-transaction.test.ts: correlated HTTP
  page results without a separate SSE event; safe view switching.
- plugins/chat-workspace/test/page-wheel-gate.test.ts: deterministic burst
  boundary, never unlocking a running RPC through silence or stale input.
- plugins/chat-workspace/test/stream_scroll/edge_paging.tsx: actual Electron
  physical edge and fractional 0.2px scrolling, nested panes, status/retry,
  plus reverse wheel/scrollbar input while loading, repeated keys, immediate
  post-commit and native scrolling, latest-anchor recovery and late resize.
- plugins/chat-workspace/test/stream_scroll/page_setup.tsx: stale scroll-range
  regression, setup-before-success, wheel/reflow continuity and traversal to
  the first and last rows of 240-row mixed pages in both paging directions.
- plugins/chat-workspace/test/stream_scroll/history_traversal.tsx and
  history_traversal.browser.cjs: production indexed pager, real Chromium wheel,
  4,000-row round trips through mixed content, long tool runs and tool-only
  history, with 0/300/800 ms simulated transport delay. Assert monotonic window
  AND visible row order, no opposite requests, and actually visible endpoints.
  Run: `npm --prefix plugins/chat-workspace run test:history-traversal`.
  Each run writes its full report under a separate `.verify-audit` directory.

Run the fail-fast check after relevant changes:

```powershell
npm run verify:scroll-paging
```

This includes typechecks, focused unit tests, renderer/backend builds,
real Electron fixtures and delayed-history traversal. The broader Markdown
suite is separate. Built JS is under plugins/chat-workspace/dist; this
gate does not replace the installed native EXE on drive C:.
