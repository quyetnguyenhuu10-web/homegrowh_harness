# Stable transcript position across history pages

## Scope and ownership

`package/chat-workspace/src/presentation/chat_container/scroll_controller.ts`
owns presentation scroll intent. Backend paging, request/response IDs, the
120-row page / 240-row mounted-window policy, persistence and HTTP/SSE transport
are unchanged. This change does not move domain state or orchestration into UI.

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
The existing boundary latch and pending-page ACK lifecycle remain in place.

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
