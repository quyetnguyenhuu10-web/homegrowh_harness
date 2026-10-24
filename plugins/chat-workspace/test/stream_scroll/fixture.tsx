import { startTransition, useEffect, useMemo } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { ChatContainer } from "../../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { ChatComposer } from "../../../../package/chat-workspace/src/presentation/chat_container/composer.public.js"
import { createChatActivityBuffer, createChatRenderBuffer, createChatContextUsageBuffer } from "../../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import type { ChatComposerItem } from "../../../../package/chat-workspace/src/presentation/chat_container/types.js"
import { scrollFixtures } from "../../demo/scroll-fixtures.js"

declare global {
  interface Window {
    scrollObserverCount: () => number
    scrollFixture: { run: (manual: boolean) => Promise<{ frames: number; ticks: number; maxGap: number; p95Gap: number; snapshots: number }>;
      beginInput: (streaming: boolean) => Promise<{ x: number; y: number }>;
      endInput: () => Promise<{ frames: number; maxGap: number; p95Gap: number; travel: number; snapshots: number }>;
      verify: () => Promise<{ paging: boolean; collapseAboveAnchor: boolean; markdownBlocks: boolean; emptyUsage: boolean; equalTotalResize: boolean; delayedPageCommit: boolean; cleanup: boolean; normalUserFlow: boolean }>; ready: boolean }
  }
}

function Fixture() {
  const buffer = useMemo(() => createChatRenderBuffer(scrollFixtures.slice(-236)), [])
  const activity = useMemo(createChatActivityBuffer, [])
  const inputBuffer = useMemo(() => ({ push() {} }), [])
  const composerItems = useMemo<readonly ChatComposerItem[]>(() => [
    { kind: "context_window", usageBuffer: createChatContextUsageBuffer({ used: null, limit: 8192 }) },
  ], [])
  useEffect(() => {
    const startedAtMs = Date.now()
    buffer.append([
      { id: "live-user", type: "user", content: "Keep this question and all existing DOM nodes stable." },
      { id: "live-thinking", type: "thinking", content: "Thinking…", lifecycle: { status: "running", startedAtMs }, tokenStream: { ownerId: "think", frame: 0 } },
      { id: "live-tool", type: "tool", name: "read", payload: { filePath: "fixture.ts", offset: 0, limit: 100 }, lifecycle: { status: "running", startedAtMs } },
      { id: "live-reply", type: "reply", content: "Beginning the reply.\n\n", tokenStream: { ownerId: "reply", frame: 0 } },
    ])
    let stopInput: (() => { frames: number; maxGap: number; p95Gap: number; travel: number; snapshots: number }) | undefined
    window.scrollFixture = { ready: true, async beginInput(streaming) {
      const startedAtMs = Date.now()
      let content = "Short conversation reply.\n\n".repeat(24)
      buffer.batch([{ type: "clear" }, { type: "append", items: [
        ...scrollFixtures.slice(-8),
        { id: "input-user", type: "user", content: "Scroll this short conversation normally." },
        { id: "input-thinking", type: "thinking", content: "Small amount of reasoning.",
          lifecycle: { status: streaming ? "running" : "completed", startedAtMs, finishedAtMs: startedAtMs } },
        { id: "input-reply", type: "reply", content,
          ...(streaming ? { tokenStream: { ownerId: "input", frame: 0 } } : {}) },
      ] }])
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const viewport = document.querySelector<HTMLDivElement>(".chat-transcript")
      if (!viewport) throw Error("Missing input viewport")
      viewport.scrollTop = viewport.scrollHeight * .45
      viewport.dispatchEvent(new Event("scroll"))
      await new Promise(done => setTimeout(done, 100))
      let frames = 0, frameId = 0, ticks = 0, snapshots = 0, last = performance.now()
      let minimum = viewport.scrollTop, maximum = minimum
      const gaps: number[] = []
      const snapshot = buffer.snapshot
      buffer.snapshot = () => { snapshots++; return snapshot() }
      const sample = (now: number) => {
        frames++; gaps.push(now - last); last = now
        minimum = Math.min(minimum, viewport.scrollTop); maximum = Math.max(maximum, viewport.scrollTop)
        frameId = requestAnimationFrame(sample)
      }
      frameId = requestAnimationFrame(sample)
      const timer = streaming ? setInterval(() => {
        content += `Fragment ${++ticks}. `
        if (ticks % 5 === 0) content += "\n\n"
        buffer.push({ id: "input-reply", type: "reply", content, tokenStream: { ownerId: "input", frame: ticks } })
      }, 12) : undefined
      stopInput = () => {
        if (timer !== undefined) clearInterval(timer)
        cancelAnimationFrame(frameId)
        buffer.snapshot = snapshot
        gaps.sort((a, b) => a - b)
        return { frames, maxGap: gaps.at(-1) ?? 0, p95Gap: gaps[Math.floor(gaps.length * .95)] ?? 0,
          travel: maximum - minimum, snapshots }
      }
      const bounds = viewport.getBoundingClientRect()
      return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
    }, async endInput() {
      if (!stopInput) throw Error("Input fixture is not running")
      const stop = stopInput
      stopInput = undefined
      return stop()
    }, async run(manual) {
      const scroller = document.querySelector<HTMLDivElement>(".chat-transcript")
      if (!scroller) throw Error("Missing scroll viewport")
      scroller.scrollTop = manual ? scroller.scrollHeight * .45 : scroller.scrollHeight
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      let ticks = 0, frames = 0, last = performance.now(), frameId = 0
      let snapshots = 0
      const snapshot = buffer.snapshot
      buffer.snapshot = () => { snapshots++; return snapshot() }
      const gaps: number[] = []
      let content = "Beginning the reply.\n\n"
      const frame = (now: number) => {
        frames++; gaps.push(now - last); last = now
        if (manual) {
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -2, bubbles: true }))
          scroller.scrollTop -= 2
        }
        frameId = requestAnimationFrame(frame)
      }
      frameId = requestAnimationFrame(frame)
      await new Promise<void>(done => {
        const timer = setInterval(() => {
          ticks++
          for (let i = 0; i < 4; i++) {
            content += `Token ${ticks}.${i} **text**. `
            if (i === 3) content += "\n\n"
            buffer.push({ id: "live-reply", type: "reply", content, tokenStream: { ownerId: "reply", frame: ticks * 4 + i } })
          }
          buffer.push({ id: "live-thinking", type: "thinking", content: `Thinking ${ticks}\n${"Context detail. ".repeat(20)}`,
            lifecycle: { status: "running", startedAtMs }, tokenStream: { ownerId: "think", frame: ticks } })
          if (ticks % 8 === 0) buffer.push({ id: "live-tool", type: "tool", name: "read",
            payload: { filePath: "fixture.ts", offset: ticks, limit: 100 }, lifecycle: { status: "running", startedAtMs } })
          if (ticks === 160) { clearInterval(timer); done() }
        }, 8)
      })
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      cancelAnimationFrame(frameId)
      const retained = buffer.snapshot().find(item => item.id === "live-reply")
      if (retained?.type !== "reply" || retained.content !== content) throw Error("Lost token data")
      const displayed = document.querySelector('[data-row-id="live-reply"]')?.textContent ?? ""
      if (!displayed.includes("160.3")) throw Error("Final token was not rendered")
      gaps.sort((a, b) => a - b)
      buffer.snapshot = snapshot
      return { frames, ticks, snapshots, maxGap: gaps.at(-1) ?? 0, p95Gap: gaps[Math.floor(gaps.length * .95)] ?? 0 }
    }, async verify() {
      const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const scroller = document.querySelector<HTMLDivElement>(".chat-transcript")
      if (!scroller) throw Error("Missing viewport")
      const inner = scroller.querySelector<HTMLElement>(".transcript-inner")
      if (!inner) throw Error("Missing transcript content")
      const viewportTop = scroller.getBoundingClientRect().top
      let naturalTop = inner.getBoundingClientRect().top - viewportTop + scroller.scrollTop
        + Number.parseFloat(getComputedStyle(inner).paddingTop)
      const users: { row: HTMLElement; bubble: HTMLElement; top: number; height: number }[] = []
      for (const child of inner.children) {
        if (!(child instanceof HTMLElement)) continue
        const bubble = child.classList.contains("transcript-row--user") ? child.querySelector<HTMLElement>(".user-bubble") : null
        if (bubble) users.push({ row: child, bubble, top: naturalTop, height: bubble.getBoundingClientRect().height })
        naturalTop += child.getBoundingClientRect().height
      }
      const active = users[10], next = users[11]
      if (!active || !next) throw Error("Missing User message rows")
      for (const { row } of users) {
        if (["sticky", "fixed"].includes(getComputedStyle(row).position)
          || row.hasAttribute("data-sticky-overflow") || row.style.getPropertyValue("--pinned-user-push"))
          throw Error("User bubble still has sticky positioning or pin displacement")
      }
      scroller.scrollTop = active.top + 1
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      await paint()
      const before = active.bubble.getBoundingClientRect().top
      const beforeNext = next.bubble.getBoundingClientRect().top
      const initialScroll = scroller.scrollTop
      scroller.scrollTop = initialScroll + 110
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      await paint()
      const travel = scroller.scrollTop - initialScroll
      if (travel < 100 || Math.abs(before - active.bubble.getBoundingClientRect().top - travel) > 2
        || Math.abs(beforeNext - next.bubble.getBoundingClientRect().top - travel) > 2
        || active.bubble.getBoundingClientRect().top >= viewportTop)
        throw Error("User messages did not scroll normally with the transcript")
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      await paint()
      const thinking = document.querySelector<HTMLButtonElement>('[data-row-id="live-thinking"] .chat-thinking__summary')
      thinking?.click(); await paint(); thinking?.click(); await paint()
      buffer.push({ id: "live-reply", type: "reply", content: "Expanded final reply.\n\n".repeat(80), tokenStream: { ownerId: "reply", frame: 1600 } })
      await paint()
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2) throw Error("Thinking collapse/reopen stopped bottom following")
      scroller.scrollTop = scroller.scrollHeight * .4
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }))
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      await paint()
      const top = scroller.getBoundingClientRect().top
      const anchor = [...scroller.querySelectorAll<HTMLElement>('.transcript-row:not(.transcript-row--user)')]
        .find(row => row.getBoundingClientRect().bottom > top)
      if (!anchor) throw Error("Missing test anchor")
      const y = anchor.getBoundingClientRect().top
      const dock = document.querySelector<HTMLElement>(".chat-composer-dock")
       const status = document.querySelector<HTMLElement>(".activity-row")
       const textarea = document.querySelector<HTMLTextAreaElement>(".chat-composer__input")
       if (!dock || !status || !textarea || scroller.contains(dock) || !inner.contains(status) || dock.contains(status))
         throw Error("Activity must scroll with the transcript, not sit on the composer")
       const height = scroller.clientHeight, scrollTop = scroller.scrollTop
       const statusHeight = status.getBoundingClientRect().height, totalHeight = scroller.scrollHeight
       for (const label of ["Đang gọi mô hình", "Đang dùng công cụ ".repeat(50), "", "Đang gọi mô hình", ""]) {
         activity.set(label); await paint()
         if (scroller.clientHeight !== height || scroller.scrollHeight !== totalHeight
           || scroller.scrollTop !== scrollTop || status.getBoundingClientRect().height !== statusHeight
           || Math.abs(anchor.getBoundingClientRect().top - y) > 1)
           throw Error("Activity label changed transcript geometry")
       }
       const statusTop = status.getBoundingClientRect().top
        scroller.scrollTop = scrollTop + 32
        scroller.dispatchEvent(new Event("scroll", { bubbles: true })); await paint()
        if (Math.abs(status.getBoundingClientRect().top - statusTop + 32) > 1)
          throw Error("Activity is fixed instead of following transcript scrolling")
        scroller.scrollTop = scrollTop
        scroller.dispatchEvent(new Event("scroll", { bubbles: true })); await paint()
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
       if (!setValue) throw Error("Missing native textarea setter")
       const dockHeight = dock.getBoundingClientRect().height
       for (const value of ["New input line\n".repeat(12), ""]) {
         setValue.call(textarea, value)
         textarea.dispatchEvent(new Event("input", { bubbles: true })); await paint()
         if (value && dock.getBoundingClientRect().height <= dockHeight)
           throw Error("Composer resize regression did not exercise input growth")
         if (scroller.clientHeight !== height || Math.abs(scroller.scrollTop - scrollTop) > 1
           || Math.abs(anchor.getBoundingClientRect().top - y) > 1)
           throw Error("Composer growth/shrink moved the chat viewport/anchor")
       }
       console.log("Composer/status overlay geometry: PASS")
       const original = buffer.snapshot()
      const older = scrollFixtures.slice(-256, -236)
      buffer.batch([{ type: "prepend", items: older }, { type: "trim_end", count: 20 }], "older", { requestId: 1, hasMore: true })
      await paint()
      if (Math.abs(anchor.getBoundingClientRect().top - y) > 2) throw Error("Older page moved the anchor")
      buffer.batch([{ type: "trim_start", count: 20 }, { type: "append", items: original.slice(-20) }], "newer", { requestId: 2, hasMore: false })
      await paint()
      if (Math.abs(anchor.getBoundingClientRect().top - y) > 2) throw Error("Newer page moved the anchor")
      // A page notification is NOT the DOM commit. Keep React's update pending,
      // publish a live append into the same commit, then move the viewport.
      // Preserve this newer user position, not the offset at notification time.
      const oldFirst = inner.firstElementChild
      startTransition(() => {
        buffer.batch([{ type: "prepend", items: older }, { type: "trim_end", count: 21 }], "older", { requestId: 3, hasMore: true })
        buffer.push({ id: "page-live-tail", type: "reply", content: "Live append batched with the page." })
      })
      scroller.scrollTop += 73
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      const delayedY = anchor.getBoundingClientRect().top
      if (inner.firstElementChild !== oldFirst || Math.abs(y - delayedY - 73) > 2)
        throw Error("Delayed page regression did not move the OLD DOM before commit")
      await paint()
      if (Math.abs(anchor.getBoundingClientRect().top - delayedY) > 2)
        throw Error("Page commit discarded input after notification or lost its intent to a live append")
      scroller.scrollTop -= 73
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      buffer.batch([{ type: "trim_start", count: 20 }, { type: "trim_end", count: 1 },
        { type: "append", items: original.slice(-21) }], "newer", { requestId: 4, hasMore: false })
      await paint()
      if (Math.abs(anchor.getBoundingClientRect().top - y) > 2)
        throw Error("Reverse page after delayed commit moved the anchor")
      // Total content height stays constant: a transcript-only observer would
      // miss this change, but the measured row index must still move the anchor.
      const allRows = [...scroller.querySelectorAll<HTMLElement>('.transcript-row')]
      const beforeAnchor = allRows.find(row => row.getBoundingClientRect().bottom < top)
      const afterAnchor = allRows.findLast(row => row.getBoundingClientRect().top > top + scroller.clientHeight
        && Number.parseFloat(getComputedStyle(row).paddingBottom) >= 16)
      if (!beforeAnchor || !afterAnchor) throw Error("Missing equal-total resize test rows")
      const total = scroller.scrollHeight
      beforeAnchor.style.paddingBottom = `${Number.parseFloat(getComputedStyle(beforeAnchor).paddingBottom) + 16}px`
      afterAnchor.style.paddingBottom = `${Number.parseFloat(getComputedStyle(afterAnchor).paddingBottom) - 16}px`
      await paint()
      if (Math.abs(total - scroller.scrollHeight) > 1 || Math.abs(anchor.getBoundingClientRect().top - y) > 2)
        throw Error("Equal-total row resize lost the visible anchor")
      scroller.querySelector<HTMLButtonElement>('.chat-thinking__summary[aria-expanded="true"]')?.click()
      await paint()
      if (Math.abs(anchor.getBoundingClientRect().top - y) > 2) throw Error("Thinking collapse above the anchor moved visible text")
      const content = "Stable **prefix**.\n\nTail"
      buffer.push({ id: "live-reply", type: "reply", content, tokenStream: { ownerId: "reply", frame: 2000 } })
      await paint()
      const prefix = document.querySelector('[data-row-id="live-reply"] strong')
      buffer.push({ id: "live-reply", type: "reply", content: content + " grows.", tokenStream: { ownerId: "reply", frame: 2001 } })
      await paint()
      if (!prefix || prefix !== document.querySelector('[data-row-id="live-reply"] strong')) throw Error("Unchanged Markdown block remounted")
      buffer.push({ id: "live-reply", type: "reply", content: "[Docs][ref]\n\nTail", tokenStream: { ownerId: "reply", frame: 2002 } })
      await paint()
      buffer.push({ id: "live-reply", type: "reply", content: "[Docs][ref]\n\nTail\n\n[ref]: https://example.org/", tokenStream: { ownerId: "reply", frame: 2003 } })
      await paint()
      if (!document.querySelector('[data-row-id="live-reply"] a[href="https://example.org/"]')) throw Error("Late Markdown reference did not update the earlier block")
      const fallback = document.createElement("div")
      fallback.hidden = true; document.body.append(fallback)
      const isolated = createRoot(fallback)
      isolated.render(<ChatComposer composerItems={[]} inputBuffer={inputBuffer} pinToBottom={() => {}}/>)
      await paint()
      const emptyUsage = !!fallback.querySelector("textarea")
      isolated.unmount(); fallback.remove()
      if (!emptyUsage) throw Error("Composer without context usage did not mount")
      // The browser may emit the collapse's clamped scroll AFTER reopen. Use
      // two commits before paint to reproduce that order deterministically.
      buffer.batch([{ type: "clear" }, { type: "append", items: [
        { id: "clamp-user", type: "user", content: "Question" },
        { id: "clamp-thinking", type: "thinking", content: "Reasoning continues.\n".repeat(45),
          lifecycle: { status: "running", startedAtMs }, tokenStream: { ownerId: "clamp", frame: 1 } },
      ] }])
      await paint()
      const toggle = document.querySelector<HTMLButtonElement>('[data-row-id="clamp-thinking"] button')
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      flushSync(() => toggle?.click()); flushSync(() => toggle?.click())
      await paint()
      buffer.push({ id: "clamp-reply", type: "reply", content: "New reply.\n\n".repeat(80), tokenStream: { ownerId: "clamp-reply", frame: 1 } })
      await paint()
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2) throw Error("Delayed collapse scroll disabled follow-bottom")
      const observedBefore = window.scrollObserverCount()
      const cleanupNode = document.createElement("div")
      cleanupNode.hidden = true; document.body.append(cleanupNode)
      const cleanupBuffer = createChatRenderBuffer([{ id: "cleanup", type: "reply", content: "Original" }])
      const cleanupRoot = createRoot(cleanupNode)
      cleanupRoot.render(<ChatContainer renderBuffer={cleanupBuffer} inputBuffer={inputBuffer}/>)
      await paint()
      if (window.scrollObserverCount() <= observedBefore) throw Error("Cleanup fixture did not attach its layout observer")
      let staleReads = 0
      const snapshot = cleanupBuffer.snapshot
      cleanupBuffer.snapshot = () => { staleReads++; return snapshot() }
      cleanupBuffer.push({ id: "cleanup", type: "reply", content: "Queued before unmount" })
      cleanupRoot.unmount(); cleanupNode.remove()
      await paint()
      if (staleReads || window.scrollObserverCount() !== observedBefore) throw Error("Unmount retained frame work or observed DOM nodes")
      return { paging: true, collapseAboveAnchor: true, markdownBlocks: true, emptyUsage: true, equalTotalResize: true, delayedPageCommit: true, cleanup: true, normalUserFlow: true }
    } }
    return () => { stopInput?.(); window.scrollFixture.ready = false }
  }, [buffer, activity])
  return <ChatContainer activityBuffer={activity} renderBuffer={buffer} inputBuffer={inputBuffer} composerItems={composerItems} scrollMode="tui" streamAnimation="flowtoken-fade"/>
}

const root = document.getElementById("root")
if (!root) throw Error("Missing streaming scroll fixture root")
createRoot(root).render(<Fixture/>)
