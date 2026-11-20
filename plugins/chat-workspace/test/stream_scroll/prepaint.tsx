import { selectionCore } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { Suspense, startTransition, useState } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../../package/chat-workspace/src/ui/presentation.public.js"

/** A delayed React commit must not postpone scrolling an already mounted row
 * that grows (image/font/Markdown layout) during the same rendering frame. */
export async function verifyScrollBeforePaint() {
  const host = document.createElement("div")
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000"
  document.body.append(host)
  const root = createRoot(host)
  const buffer = createChatRenderBuffer([{ id: "paint-reply", type: "reply",
    content: "Existing paragraph.\n\n".repeat(40) }])
  let delay: (value: boolean) => void = () => {}
  let release = () => {}
  const waiting = new Promise<void>(done => { release = done })
  let released = false
  function Gate({ pending }: { pending: boolean }) {
    if (pending && !released) throw waiting
    return null
  }
  function Fixture() {
    const [pending, setPending] = useState(false)
    delay = setPending
    return <Suspense fallback={<div>Loading</div>}>
      <ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }} scrollMode="tui"/>
      <Gate pending={pending}/>
    </Suspense>
  }
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  let observer: ResizeObserver | undefined
  try {
    flushSync(() => root.render(<Fixture/>))
    await paint()
    const viewport = host.querySelector<HTMLDivElement>(".chat-transcript")!
    const inner = host.querySelector<HTMLElement>(".transcript-inner")!
    const row = host.querySelector<HTMLElement>('[data-row-id="paint-reply"]')!
    if (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 1)
      throw Error("Initial transcript exposed its old position")
    let checks = 0
    const gaps: number[] = []
    // Registered after the controller, then sampled after observer delivery:
    // this is the layout/paint boundary, not the next frame after correction.
    observer = new ResizeObserver(() => queueMicrotask(() => {
      checks++
      gaps.push(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop)
    }))
    observer.observe(inner)
    await paint()
    gaps.length = 0
    const before = checks
    startTransition(() => {
      delay(true)
      buffer.push({ id: "paint-pending", type: "reply", content: "Pending transition" })
    })
    // A late image/reflow changes the OLD DOM while React has a bottom intent
    // queued for its NEW DOM. This growth still needs same-frame correction.
    row.style.paddingBottom = "240px"
    await paint()
    if (host.querySelector('[data-row-id="paint-pending"]'))
      throw Error("Pre-paint regression did not delay the React commit")
    if (checks === before || !gaps.length) throw Error("Pre-paint observer did not see content growth")
    if (gaps.some(gap => gap > 1)) throw Error("Bottom correction missed the paint boundary: " + JSON.stringify(gaps))
    released = true
    release()
    await paint()
    if (!host.querySelector('[data-row-id="paint-pending"]')
      || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 1)
      throw Error("Delayed commit did not retain bottom following")
    gaps.length = 0
    for (let frame = 1; frame <= 12; frame++) {
      buffer.push({ id: "paint-pending", type: "reply",
        content: "Streaming paragraph.\n\n".repeat(frame * 3), tokenStream: { ownerId: "paint-stream", frame } })
      await paint()
    }
    if (!gaps.length || gaps.some(gap => gap > 1))
      throw Error("Streaming exposed an unscrolled frame: " + JSON.stringify(gaps))
    // Real user input keeps ownership even if a queued commit wanted bottom.
    startTransition(() => {
      buffer.push({ id: "paint-next", type: "reply", content: "A later reply" })
    })
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }))
    viewport.dispatchEvent(new Event("scroll", { bubbles: true }))
    const manualTop = viewport.scrollTop
    await paint()
    if (Math.abs(viewport.scrollTop - manualTop) > 1) throw Error("Queued bottom intent overrode manual scroll")
    return { beforePaint: true, streamingBeforePaint: true, manualInputWins: true }
  } finally {
    observer?.disconnect()
    released = true
    release()
    root.unmount()
    host.remove()
  }
}
