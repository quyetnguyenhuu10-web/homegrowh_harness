import { selectionCore } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../../package/chat-workspace/src/ui/presentation.public.js"

/** Exercise the actual keyed Desktop container's history-open lifecycle. */
export async function verifyOpeningBottom() {
  const host = document.createElement("div")
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000"
  document.body.append(host)
  let root = createRoot(host)
  let mounted = true
  const inputBuffer = { push() {} }
  const paint = () => new Promise<void>(done => requestAnimationFrame(() =>
    requestAnimationFrame(() => done())))
  const history = (prefix: string) => Array.from({ length: 24 }, (_, index) => ({
    id: `${prefix}-${index}`, type: "reply" as const,
    content: `Historical response ${index}.\n\n` + "Restored conversation. ".repeat(35),
  }))
  const first = createChatRenderBuffer()
  const second = createChatRenderBuffer()
  const show = (key: string, renderBuffer: typeof first, transcriptLoading: boolean) =>
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} key={key} renderBuffer={renderBuffer}
      inputBuffer={inputBuffer} scrollMode="tui" transcriptLoading={transcriptLoading}/>))
  const viewport = () => {
    const node = host.querySelector<HTMLDivElement>(".chat-transcript")
    if (!node) throw Error("Missing restored transcript")
    return node
  }
  const bottom = (phase: string) => {
    const node = viewport()
    if (node.clientHeight <= 0 || node.scrollHeight <= node.clientHeight + 300)
      throw Error(`No scrollable history in ${phase}`)
    const remaining = node.scrollHeight - node.clientHeight - node.scrollTop
    if (remaining > 2) throw Error(`${phase}: opening did not reach bottom (${remaining}px)`)
    return node
  }
  try {
    // A: history arrives while the spinner is still mounted, then the
    // authoritative ready receipt arrives in a different React commit.
    show("conversation-a", first, true)
    await paint()
    first.batch([{ type: "clear" }, { type: "append", items: history("a") }])
    await paint()
    show("conversation-a", first, false)
    await paint()
    const a = bottom("initial startup history")

    // Chromium may clamp scrollTop during image/font/dock reflow or remount.
    // Without reader input that clamp must not permanently cancel opening.
    a.scrollTop = 0
    a.dispatchEvent(new Event("scroll", { bubbles: true }))
    await paint()
    bottom("native clamp after startup")
    const row = a.querySelector<HTMLElement>('[data-row-id="a-23"]')!
    row.style.paddingBottom = "330px"
    await paint()
    bottom("late row resize after startup")

    // Explicit reader scrolling must still beat follow-bottom.
    a.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }))
    a.scrollTop = 100
    a.dispatchEvent(new Event("scroll", { bubbles: true }))
    await paint()
    row.style.paddingBottom = "480px"
    await paint()
    if (Math.abs(a.scrollTop - 100) > 2)
      throw Error("Reader wheel did not release opening follow-bottom")

    // B: switching conversations while the application remains alive.
    show("conversation-b", second, true)
    await paint()
    second.batch([{ type: "clear" }, { type: "append", items: history("b") }])
    await paint()
    show("conversation-b", second, false)
    await paint()
    bottom("switch to another conversation")

    // Back to A: a fresh keyed view must never restore its previous scrollTop.
    show("conversation-a-reopen", first, false)
    await paint()
    bottom("switch back to previously scrolled conversation")

    // Simulate app restart: remount with an existing history buffer.
    root.unmount()
    mounted = false
    root = createRoot(host)
    mounted = true
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} key="app-restart" renderBuffer={first}
      inputBuffer={inputBuffer} scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    bottom("application restart")
    // Reader movement between the rows commit and history-ready receipt wins.
    show("conversation-pending-ready", first, true)
    await paint()
    const pending = viewport()
    pending.dispatchEvent(new WheelEvent("wheel", { deltaY: -180, bubbles: true, cancelable: true }))
    await paint()
    const readingTop = pending.scrollTop
    show("conversation-pending-ready", first, false)
    await paint()
    if (Math.abs(pending.scrollTop - readingTop) > 2)
      throw Error("History-ready receipt overrode reader scrolling during opening")
    return { startup: true, switchConversation: true, restart: true, nativeClamp: true, readerInput: true, inputBeforeReady: true }
  } finally {
    if (mounted) root.unmount()
    host.remove()
  }
}

/** A split changes wrapping and viewport size; a native scroll may be delivered
 * before ResizeObserver publishes the new geometry. */
export async function verifySplitResizeBottom() {
  const host = document.createElement("div")
  host.style.cssText = "position:fixed;top:0;left:0;width:850px;height:620px;display:flex;flex-direction:column;z-index:10000"
  document.body.append(host)
  const root = createRoot(host)
  const inputBuffer = { push() {} }
  const buffer = createChatRenderBuffer(Array.from({ length: 32 }, (_, index) => ({
    id: `split-row-${index}`, type: "reply" as const,
    content: `Response ${index}. \n\n` + "Panel resizing must preserve the bottom. ".repeat(85),
  })))
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const remaining = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={inputBuffer} scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>(".chat-transcript")
    if (!node || node.scrollHeight - node.clientHeight < 300) throw Error("Missing scrollable split fixture")
    // End the startup follow and explicitly regain bottom through reader input.
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -140, bubbles: true, cancelable: true }))
    await paint()
    if (remaining(node) < 50) throw Error("Wheel did not release initial bottom pin")
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: 100000, bubbles: true, cancelable: true }))
    await paint()
    if (remaining(node) > 2) throw Error("Reader could not reacquire the physical bottom")
    const oldHeight = node.scrollHeight
    host.style.width = "430px"
    // Emulate Chromium's adjustment in the same turn as a split reflow, before
    // its delayed ResizeObserver callback gets the new physical dimensions.
    node.scrollTop = Math.max(0, node.scrollTop - 35)
    node.dispatchEvent(new Event("scroll", { bubbles: true }))
    if (node.scrollHeight <= oldHeight + 100) throw Error("Split fixture did not trigger wrapping")
    await paint()
    if (remaining(node) > 2) throw Error(`Split reflow lost the bottom pin: ${remaining(node)}px`)
    for (const [width, height] of [[700, 740], [400, 500], [920, 800]] as const) {
      host.style.width = width + "px"
      host.style.height = height + "px"
      await paint()
      if (remaining(node) > 2) throw Error(`Split resize ${width}x${height} lost bottom following: ${remaining(node)}px`)
    }
    buffer.append([{ id: "split-tail", type: "reply", content: "An appended live reply.\n\n".repeat(50) }])
    await paint()
    if (remaining(node) > 2) throw Error("Live append stopped following after split resize")
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -350, bubbles: true, cancelable: true }))
    await paint()
    if (remaining(node) < 80) throw Error("Reader wheel failed to unpin after resize")
    host.style.width = "570px"
    await paint()
    if (remaining(node) < 80) throw Error("Split resize incorrectly repinned a reader of older content")
    buffer.append([{ id: "split-later", type: "reply", content: "More live content.\n\n".repeat(40) }])
    await paint()
    if (remaining(node) < 80) throw Error("Live append dragged the reader back to the bottom")
    // A direct return to the physical bottom, even before a queued scroll
    // notification, must re-arm bottom-follow on the next pre-mutation snapshot.
    node.scrollTop = node.scrollHeight
    buffer.append([{ id: "split-resume", type: "reply", content: "Bottom was regained.\n\n".repeat(35) }])
    await paint()
    if (remaining(node) > 2) throw Error("Physical bottom did not resume following after reader returned")
    return { splitResizeBottom: true, subsequentStream: true, manualScrollIndependent: true, physicalBottomResumes: true }
  } finally {
    root.unmount()
    host.remove()
  }
}
