import { selectionCore, createChatRenderBuffer } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ChatContainer } from '../support/composed_chat_container.js'
import type { ChatPageRequest } from '../../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js'

/** Exercise the renderer -> existing page request buffer -> page receipt path.
 * Proximity, passive layout changes and a repeated edge gesture must not
 * silently request extra pages. */
export async function verifyEdgePaging() {
  await verifyOldestBoundary()
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const rows = Array.from({ length: 32 }, (_, index) => ({
    id: `edge-${index}`, type: 'reply' as const,
    content: `Message ${index}.\n\n` + 'Long enough to scroll. '.repeat(35),
  }))
  // Mount the conversation's very first reply outside the initial viewport.
  // Its code must have a real height before the reader reaches the start.
  rows[0]!.content = 'Oldest reply.\n\n```text\n'
    + Array.from({ length: 70 }, (_, index) => `Historical code line ${index}`).join('\n') + '\n```'
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: request => { requests.push(request) } }}
      scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    if (!node || node.scrollHeight - node.clientHeight < 600)
      throw Error('Edge paging fixture needs a scrollable transcript')

    const oldestCode = host.querySelector<HTMLElement>('[data-row-id="edge-0"] [data-streamdown="code-block"]')!
    if (!oldestCode || getComputedStyle(oldestCode).contentVisibility !== 'visible'
      || getComputedStyle(oldestCode).containIntrinsicSize !== 'none')
      throw Error('Oldest mounted code reply still defers its layout until scrolled into view')
    const loadedHeight = oldestCode.getBoundingClientRect().height
    if (loadedHeight < 500) throw Error('Oldest code fixture did not lay out its full content')
    node.scrollTop = 200
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length || node.scrollTop <= 1)
      throw Error('A near-edge wheel gesture requested a page before reaching the boundary')
    if (Math.abs(oldestCode.getBoundingClientRect().height - loadedHeight) > 1
      || Math.abs(node.scrollTop - 150) > 1)
      throw Error('Revealing already loaded oldest code changed its height or jumped the reader')

    // Native scrollbar drag may dispatch scroll only AFTER pointerup. The
    // scroll event must stand on its own; no recent-wheel/pointer heuristic.
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 0
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    if (requests.length !== 1 || requests[0]?.direction !== 'older' || requests[0]?.requestId !== 1)
      throw Error('Scrollbar scroll event at top failed to request the previous page')
    const firstRow = host.querySelector<HTMLElement>('[data-row-id="edge-0"]')!
    firstRow.style.paddingBottom = '100px'
    await paint()
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 1) throw Error('Resize or Ctrl+wheel incorrectly requested another page')

    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 1 || requests[0]?.direction !== 'older' || requests[0]?.requestId !== 1)
      throw Error('Touching the top did not route a typed older-page request')
    for (let index = 0; index < 5; index++)
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 1) throw Error('Repeated wheel at a pending page boundary requested duplicate pages')

    const older = Array.from({ length: 8 }, (_, index) => ({
      id: `older-${index}`, type: 'reply' as const, content: `Older ${index}.\n\n` + 'Historical text. '.repeat(30),
    }))
    buffer.batch([{ type: 'prepend', items: older }], 'older', {
      requestId: requests[0]!.requestId, hasMore: true, hasOlder: true, hasNewer: true,
    })
    await paint()
    if (node.scrollTop <= 1) throw Error('Older-page response lost the visible scroll anchor')
    // Fresh scrollbar input can move into the other edge and request there.
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = node.scrollHeight
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (requests.length !== 2 || requests[1]?.direction !== 'newer' || requests[1]?.requestId !== 2)
      throw Error('Bottom scroll event did not route a typed newer-page request')
    const newerSkeleton = host.querySelector<HTMLElement>('.transcript-inner > .chat-page-transaction[data-direction="newer"]')
    if (!newerSkeleton || !newerSkeleton.querySelector('.chat-page-transaction__skeleton')
      || newerSkeleton.getBoundingClientRect().top >= node.getBoundingClientRect().bottom)
      throw Error('Newer-page skeleton was not revealed inside the transcript')
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 2) throw Error('Bottom wheel repeated a pending page')
    buffer.batch([], 'newer', { requestId: requests[1]!.requestId, hasMore: true, rejected: true })
    await paint()
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 2) throw Error('Wheel momentum after rejection issued a second request')
    await new Promise(resolve => setTimeout(resolve, 290))
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 3 || requests[2]?.direction !== 'newer' || requests[2]?.requestId !== 3)
      throw Error('Rejected page did not reopen the same edge for a later explicit scroll request')
    // A successful ACK may contain no new renderable row even though the
    // backend still reports older/newer pages. A fresh wheel gesture must be
    // able to request that SAME edge again, rather than deadlocking its ID.
    buffer.batch([], 'newer', {
      requestId: requests[2]!.requestId, hasMore: true, hasOlder: true, hasNewer: true,
    })
    await paint()
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 3) throw Error('Momentum after empty page immediately requested the same page')
    await new Promise(resolve => setTimeout(resolve, 290))
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 4 || requests[3]?.direction !== 'newer' || requests[3]?.requestId !== 4)
      throw Error('A successful empty page permanently latched its unchanged edge')
    buffer.batch([], 'newer', {
      requestId: requests[3]!.requestId, hasMore: true, hasOlder: true, hasNewer: true,
    })
    await paint()
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight - 70)
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    node.scrollTop = node.scrollHeight
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (requests.length !== 5 || requests[4]?.direction !== 'newer' || requests[4]?.requestId !== 5)
      throw Error('Returning to an unchanged physical edge failed to request a new page')
    return { nearEdgeNoRequest: true, topRequest: true, deduplicated: true, newerRequest: true,
      scrollAfterPointerUp: true, rejectedRetry: true, emptyReceiptRetry: true, leaveAndReturn: true,
      inertiaCannotRetry: true }
  } finally {
    root.unmount()
    host.remove()
  }
}

/** A terminal Older receipt has no new rows to replace the loading surface.
 * Assert actual message boxes, not just scrollTop: an in-flow placeholder can
 * move all the content while scrollTop stays exactly zero. */
async function verifyOldestBoundary() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const buffer = createChatRenderBuffer(Array.from({ length: 24 }, (_, index) => ({
    id: `oldest-${index}`, type: 'reply' as const,
    content: `History ${index}. ` + 'Retained message. '.repeat(60),
  })))
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: request => { requests.push(request) } }}
      scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    const first = host.querySelector<HTMLElement>('[data-row-id="oldest-0"]')!
    // Capture geometry at zero before React inserts the pending placeholder.
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 0
    const top = first.getBoundingClientRect().top
    const height = node.scrollHeight
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    const assertStable = (phase: string) => {
      if (host.querySelector('[data-row-id="oldest-0"]') !== first
        || Math.abs(first.getBoundingClientRect().top - top) > 1
        || Math.abs(node.scrollTop) > 1 || Math.abs(node.scrollHeight - height) > 1)
        throw Error(`Oldest page displaced retained content during ${phase}: ` +
          JSON.stringify({ top, actualTop: first.getBoundingClientRect().top, scrollTop: node.scrollTop,
            height, actualHeight: node.scrollHeight }))
    }
    if (requests.length !== 1 || !host.querySelector('.chat-page-transaction[data-direction="older"]'))
      throw Error('Oldest-boundary fixture did not enter a pending Older request')
    assertStable('request')
    buffer.batch([], 'older', { requestId: requests[0]!.requestId,
      hasMore: false, hasOlder: false, hasNewer: false })
    await paint()
    assertStable('empty terminal receipt')
    if (host.querySelector('.chat-page-transaction')) throw Error('Terminal loading surface was not removed')
    await new Promise(resolve => setTimeout(resolve, 290))
    for (let index = 0; index < 4; index++) {
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }))
      await paint()
      assertStable('repeated wheel at exhausted boundary')
    }
    if (requests.length !== 1) throw Error('Exhausted oldest page requested history again')
  } finally {
    root.unmount()
    host.remove()
  }
}

/** A native scrollbar can cross the final subpixel of an edge without moving
 * half a CSS pixel. That last real scroll event still has to request a page. */
export async function verifyFractionalEdgePaging() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const rows = Array.from({ length: 24 }, (_, index) => ({
    id: `fractional-${index}`, type: 'reply' as const,
    content: `Reply ${index}\n\n` + 'Long row. '.repeat(85),
  }))
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: request => { requests.push(request) } }}
      scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    if (node.scrollHeight <= node.clientHeight + 600) throw Error('Fractional-edge fixture is not scrollable')
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 2.25
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    if (requests.length) throw Error('Outside the fractional physical edge requested too early')
    const before = node.scrollTop
    node.scrollTop = 1.9
    const delta = Math.abs(node.scrollTop - before)
    if (!(delta > 0 && delta <= 0.5))
      throw Error(`Browser could not express a <=half-pixel scroll gesture (${before} -> ${node.scrollTop}, delta=${delta})`)
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (requests.length !== 1 || requests[0]?.direction !== 'older')
      throw Error('The last fractional scroll event crossing the top edge missed pagination')
    return { fractionalMovement: delta, pageRequested: true }
  } finally {
    root.unmount()
    host.remove()
  }
}

/** The UI must expose the same requestId throughout dispatch, transport
 * receipt and DOM commit; an explicit backend failure must offer a working
 * retry rather than leaving an invisible permanent page lock. */
export async function verifyPageTransactionPhases() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const rows = Array.from({ length: 30 }, (_, index) => ({
    id: `transaction-${index}`, type: 'reply' as const,
    content: `Row ${index}\n\n` + 'Stable content. '.repeat(80),
  }))
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: value => { requests.push(value) } }}
      scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    const region = host.querySelector<HTMLDivElement>('.chat-transcript-region')!
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 250
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    node.scrollTop = 0
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (requests.length !== 1 || region.dataset.pagePhase !== 'requested'
      || region.dataset.pageRequestId !== '1' || region.dataset.pageOrigin !== 'scroll')
      throw Error('Real edge event did not create a visible correlated request transaction: '
        + JSON.stringify({ requests, phase: region.dataset.pagePhase, requestId: region.dataset.pageRequestId,
          origin: region.dataset.pageOrigin, scrollTop: node.scrollTop,
          maximum: node.scrollHeight - node.clientHeight }))
    const originalRow = host.querySelector<HTMLElement>('[data-row-id="transaction-0"]')!
    const position = () => originalRow.getBoundingClientRect().top - node.getBoundingClientRect().top
    const skeleton = host.querySelector<HTMLElement>('.transcript-inner > .chat-page-transaction[data-direction="older"]')
    if (!skeleton || skeleton.getBoundingClientRect().height < 85
      || !skeleton.querySelector('.chat-page-transaction__skeleton')
      || getComputedStyle(skeleton).position !== 'absolute'
      || Math.abs(position() - Number.parseFloat(getComputedStyle(originalRow.parentElement!).paddingTop)) > 2
      || node.scrollTop > 2
      || host.querySelector('.chat-transcript-region > .chat-page-transaction'))
      throw Error('The top loading surface displaced the transcript instead of overlaying its boundary')
    const readingY = position()
    for (let index = 0; index < 3; index++)
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }))
    await paint()
    if (requests.length !== 1) throw Error('Pending page transaction allowed duplicate wheel requests')
    const older = Array.from({ length: 8 }, (_, index) => ({
      id: index === 0 ? 'transaction-before' : `transaction-before-${index}`,
      type: 'reply' as const, content: `Older historical row ${index}.`,
    }))
    buffer.batch([{ type: 'prepend', items: older }], 'older',
      { requestId: 1, hasMore: true, hasOlder: true, hasNewer: true })
    await paint()
    if (region.dataset.pagePhase !== 'committed'
      || !buffer.snapshot().some(row => row.id === 'transaction-before'))
      throw Error('Correlated page result did not complete after DOM commit')
    if (host.querySelector('.chat-page-transaction')
      || Math.abs(position() - readingY) > 2)
      throw Error('Page receipt did not remove the loading surface while preserving the retained reading anchor: '
        + JSON.stringify({ before: readingY, after: position(), page: region.dataset.pagePhase }))
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 0
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (requests.length !== 2 || region.dataset.pagePhase !== 'requested'
      || region.dataset.pageRequestId !== '2')
      throw Error('New physical edge failed to acquire a fresh request after the first commit')
    buffer.batch([], 'older', { requestId: 2, hasMore: true, rejected: true })
    await paint()
    if (region.dataset.pagePhase !== 'rejected'
      || !host.querySelector('.transcript-inner > .chat-page-transaction[data-phase="rejected"] button'))
      throw Error('Backend rejection did not show the retry state')
    host.querySelector<HTMLButtonElement>('.chat-page-transaction button')!.click()
    await paint()
    if (requests.length !== 3 || requests[2]?.requestId !== 3 || region.dataset.pagePhase !== 'requested')
      throw Error('Retry button failed to issue one new correlated request')
    buffer.batch([], 'older', { requestId: 3, hasMore: false, hasOlder: false, hasNewer: true })
    await paint()
    if (region.dataset.pagePhase !== 'committed')
      throw Error('Empty successful page receipt did not commit or free the request lock')
    return { requested: true, singleFlight: true, committed: true, rejected: true, retry: true }
  } finally {
    root.unmount()
    host.remove()
  }
}

/** Loading and anchor correction must never take ownership of reader input. */
export async function verifyPageScrollContinuity() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const rows = Array.from({ length: 28 }, (_, index) => ({
    id: 'continuity-' + index, type: 'reply' as const, content: 'Historical item. '.repeat(90),
  }))
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: request => { requests.push(request) } }}
      transcriptLoading={false} scrollMode="tui"/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    const region = host.querySelector<HTMLDivElement>('.chat-transcript-region')!
    const row = host.querySelector<HTMLElement>('[data-row-id="continuity-0"]')!
    const y = () => row.getBoundingClientRect().top - node.getBoundingClientRect().top
    const wheel = (deltaY: number) => node.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaY, deltaMode: 0,
    }))
    wheel(-node.scrollHeight)
    await paint()
    if (requests.length !== 1 || region.dataset.pagePhase !== 'requested')
      throw Error('Wheel-to-top failed to start a page')
    // Reverse direction immediately while the backend still owes the receipt.
    wheel(240)
    await paint()
    if (Math.abs(node.scrollTop - 240) > 2 || requests.length !== 1)
      throw Error('Loading page blocked reverse wheel input or duplicated a request')
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = 360
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    await paint()
    if (Math.abs(node.scrollTop - 360) > 2) throw Error('Loading page snapped scrollbar back')
    for (const key of ['ArrowUp', 'PageUp', 'PageDown', 'Home', 'End', ' ']) {
      const event = new KeyboardEvent('keydown', { key, repeat: true, bubbles: true, cancelable: true })
      node.dispatchEvent(event)
      if (event.defaultPrevented) throw Error('Loading page swallowed repeated ' + key)
    }
    const latestY = y()
    const older = Array.from({ length: 9 }, (_, index) => ({
      id: 'continuity-before-' + index, type: 'reply' as const,
      content: 'Prepending historical text. '.repeat(80),
    }))
    buffer.batch([{ type: 'prepend', items: older }], 'older',
      { requestId: 1, hasMore: true, hasOlder: true, hasNewer: true })
    await paint()
    // Readiness is explicit now, not an assumption that two frames suffice
    // for React commit plus the measured setup frame on a busy renderer.
    for (let attempt = 0; region.dataset.pagePhase !== 'committed' && attempt < 10; attempt++) await paint()
    if (region.dataset.pagePhase !== 'committed' || Math.abs(y() - latestY) > 2)
      throw Error('Page commit restored the request-time position instead of the latest reading anchor: '+JSON.stringify({phase:region.dataset.pagePhase,before:latestY,after:y(),top:node.scrollTop}))
    const committedTop = node.scrollTop
    wheel(-58)
    await paint()
    if (Math.abs(node.scrollTop - (committedTop - 58)) > 2 || requests.length !== 1)
      throw Error('Post-commit wheel was frozen or requested a duplicate page')
    const nativeTop = node.scrollTop - 120
    node.scrollTop = nativeTop
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    if (Math.abs(node.scrollTop - nativeTop) > 2) throw Error('Native scroll was rolled back after commit')
    // With no new reader input, late row geometry still preserves the new anchor.
    const visible = [...host.querySelectorAll<HTMLElement>('.transcript-row[data-row-id]')]
      .find(element => element.getBoundingClientRect().bottom > node.getBoundingClientRect().top)!
    const visibleY = visible.getBoundingClientRect().top - node.getBoundingClientRect().top
    host.querySelector<HTMLElement>('[data-row-id="continuity-before-0"]')!.style.paddingBottom = '180px'
    await paint()
    if (Math.abs(visible.getBoundingClientRect().top - node.getBoundingClientRect().top - visibleY) > 2)
      throw Error('Late resize lost the reader anchor after free scrolling')
    return { pendingWheelMoves: true, pendingScrollbarMoves: true, repeatedKeysAllowed: true,
      latestAnchorPreserved: true, postCommitWheelMoves: true, nativeScrollMoves: true,
      lateResizeAnchored: true, exactlyOneRequest: requests.length === 1 }
  } finally { root.unmount(); host.remove() }
}

/** A wheel over an independently scrollable tool body must reach the outer
 * pagination boundary when (and only when) the inner scroller is exhausted. */
export async function verifyNestedBoundaryPaging() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: `nested-${index}`, type: 'reply' as const,
    content: `Reply ${index}\n\n` + 'Long transcript row. '.repeat(45),
  }))
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{ push() {} }} requestBuffer={{ push: request => { requests.push(request) } }}
      scrollMode="tui"/>))
    await paint()
    const viewport = host.querySelector<HTMLDivElement>('.chat-transcript')!
    if (viewport.scrollHeight <= viewport.clientHeight + 400)
      throw Error('Nested-edge fixture requires a long transcript')
    const row = host.querySelector<HTMLElement>('[data-row-id="nested-0"]')!
    const pane = document.createElement('div')
    pane.className = 'tool-group__scroll'
    pane.style.cssText = 'height:80px;overflow-y:auto'
    const content = document.createElement('div')
    content.style.height = '500px'
    pane.append(content)
    row.append(pane)
    const terminal = document.createElement('div')
    terminal.className = 'terminal-tool__viewport'
    row.append(terminal)
    viewport.scrollTop = 0
    const wheel = (target: Element, deltaY: number) =>
      target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }))
    pane.scrollTop = 75
    wheel(pane, -40)
    if (requests.length) throw Error('Scrolling within an available tool pane requested conversation history')
    wheel(terminal, -120)
    if (requests.length) throw Error('Terminal wheel incorrectly requested conversation history')
    pane.scrollTop = 0
    wheel(pane, -120)
    await paint()
    if (requests.length !== 1 || requests[0]?.direction !== 'older')
      throw Error('Wheel over an exhausted nested pane missed the transcript boundary')
    buffer.batch([], 'older', { requestId: requests[0]!.requestId, hasMore: true, hasOlder: true, hasNewer: false })
    await paint()
    viewport.tabIndex = 0
    viewport.focus()
    viewport.scrollTop = 0
    viewport.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    await paint()
    if (requests.length !== 2 || requests[1]?.direction !== 'older')
      throw Error('Home key at the same completed page edge failed to request another page')
    return { nestedOwner: true, terminalOwner: true, exhaustedNestedBoundary: true, keyboardBoundary: true }
  } finally {
    root.unmount()
    host.remove()
  }
}
