# Transcript bottom-follow across split resizing

## Goal and owner

The shared chat UI owns bottom-following in
`package/chat-ui-react/src/presentation/chat_container/scroll_controller.ts`.
Neither the Desktop Host nor any particular split component should implement
its own scroll-to-bottom loop.

## Regression and correction

Resizing a split pane changes both the transcript viewport height and the
wrapping/height of rendered rows. Chromium may clamp `scrollTop` and dispatch
`scroll` **before** `ResizeObserver` updates the cached viewport geometry.
The controller previously treated every unmatched upward `scrollTop` movement
as reader intent and cleared the bottom pin, even when the reader was at the
live tail and had not scrolled.

On this exceptional path, compare live viewport geometry with the last measured
size. While pinned, an upward coordinate change with no actual upward reader
gesture is a layout clamp if the physical dimensions have changed **or** the
transcript is still physically at its bottom. Keep the pin and allow the layout
observer to bring the viewport to its current actual bottom.

The physical measurement runs only on an upward movement while currently pinned
and without explicit upward input, not on every wheel, token or scroll event.
At the pre-mutation render commit, the controller also reacquires follow if the
old DOM is **actually** at the bottom and the cached near-edge check agrees.
This guard avoids forced layout reads for every streamed token while the reader
is above the tail.
Wheel, scrollbar and touch/pointer upward gestures still release the pin; a
reader above the tail retains their anchor while resizing and on further appends.
Existing newer-history-window and page-transaction protections remain in place.

## Verification status (November 20, 2026)

- [x] SDK `npm --prefix package/chat-ui-react run typecheck`: PASS
- [x] Workspace `npm --prefix plugins/chat-workspace run typecheck`: PASS
- [x] UI package `npm --prefix package/chat-ui-react run build`: PASS (ESM, declarations, styles; no native build)
- [x] Focused unit: `bun test --preload ./test/react-peers.ts test/scroll-follow-intent.test.ts`: PASS (5 tests, 35 assertions)
- [x] Focused real Chromium/Electron: `npm --prefix plugins/chat-workspace run test:stream-scroll -- --split-only`: PASS (split width/height, pre-observer scroll, following a live append, manual reader independence, returning to the physical bottom)
- [x] Strict production source boundaries: 0 violations / 1,697 files
- [ ] Full `test:stream-scroll -- --opening-only` currently stops in existing `verifyPageSetup` with `Page did not finish setup`, before reaching the added resize test. The focused resize test runs independently.

## Edge cases to continue monitoring

- Touch inertia after native pointer cancel while layout changes in the same
  frame; verify on mobile clients with a touch device.
- Native page-transaction reflows and offscreen pane promotion; this fix does
  not change the existing page commit policy.
- Installed Desktop runtime may need a UI bundle rebuild to consume the shared
  source change; no Desktop Host file was modified here.
