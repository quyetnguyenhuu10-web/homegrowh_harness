import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { createChatActivityBuffer, createChatRenderBuffer } from "../../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import type { ActiveConversationSession } from "../../../../package/chat-workspace/src/presentation/navigation/activity.public.js"

function Fixture() {
  const buffer = useMemo(() => createChatRenderBuffer(Array.from({ length: 20 }, (_, index) => ({
    id: `old-${index}`, type: "reply" as const, content: "Existing conversation paragraph.\n\n".repeat(5),
  }))), [])
  const activity = useMemo(createChatActivityBuffer, [])
  const [session, setSession] = useState<ActiveConversationSession | null>(null)
  return <ChatContainer renderBuffer={buffer} activityBuffer={activity} activeSession={session}
    scrollMode="tui" inputBuffer={{ push(input) {
      if (input.type !== "send") return
      activity.set("Đang gọi mô hình")
      buffer.push({ id: input.id, type: "user", content: input.text })
      // Host activity can arrive after the optimistic User, before any token.
      setTimeout(() => setSession({ sendId: input.id, prompt: input.text, startedAtMs: Date.now() }), 80)
    } }}/>
}
const root = document.getElementById("root")!
createRoot(root).render(<Fixture/>)
const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
async function verify() {
  await paint(); await paint()
  const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!
  const nativeSet = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
  nativeSet.call(textarea, "New local Send before any model response.")
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  await paint()
  document.querySelector<HTMLButtonElement>(".chat-composer__send")!.click()
  const samples = []
  for (let frame = 0; frame < 40; frame++) {
    await new Promise<void>(done => requestAnimationFrame(() => done()))
    const status = document.querySelector<HTMLElement>(".activity-row")!
    const dock = document.querySelector<HTMLElement>(".chat-composer-dock")!
    const viewport = document.querySelector<HTMLElement>(".chat-transcript")!
    const rect = status.getBoundingClientRect(), overlay = dock.getBoundingClientRect()
    samples.push({ frame, text: status.textContent, statusBottom: rect.bottom, dockTop: overlay.top,
      visible: rect.bottom <= overlay.top && rect.top >= viewport.getBoundingClientRect().top,
      top: viewport.scrollTop, max: viewport.scrollHeight - viewport.clientHeight,
      clearance: getComputedStyle(viewport.firstElementChild!).paddingBottom })
  }
  const status = document.querySelector<HTMLElement>(".activity-row")!
  const label = status.querySelector<HTMLElement>(".activity-row__text")!
  const viewport = document.querySelector<HTMLElement>(".chat-transcript")!
  const statusOrigin = status.getBoundingClientRect().top + viewport.scrollTop
  const labelOrigin = label.getBoundingClientRect().top + viewport.scrollTop
  const animation = label.getAnimations()[0]
  const scrollErrors: unknown[] = []
  let fadeMutations = 0
  const fadeObserver = new MutationObserver(records => { fadeMutations += records.length })
  fadeObserver.observe(viewport, { attributes: true, attributeFilter: ["data-shadow-bottom"] })
  let animationTime = Number(animation?.currentTime ?? 0)
  for (let frame = 0; frame < 72; frame++) {
    const before = viewport.scrollTop
    const deltaY = Math.floor(frame / 18) % 2 === 0 ? -4 : 4
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }))
    const expected = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, before + deltaY))
    await new Promise<void>(done => requestAnimationFrame(() => done()))
    const rowDrift = status.getBoundingClientRect().top + viewport.scrollTop - statusOrigin
    const labelDrift = label.getBoundingClientRect().top + viewport.scrollTop - labelOrigin
    const nextTime = Number(animation?.currentTime ?? 0)
    if (Math.abs(rowDrift) > .5 || Math.abs(labelDrift) > .5 || Math.abs(viewport.scrollTop - expected) > 1
      || status !== document.querySelector(".activity-row") || label.getAnimations()[0] !== animation || nextTime < animationTime)
      scrollErrors.push({ frame, rowDrift, labelDrift, expected, actual: viewport.scrollTop, nextTime, animationTime })
    animationTime = nextTime
  }
  fadeMutations += fadeObserver.takeRecords().length
  fadeObserver.disconnect()
  if (fadeMutations > 4) scrollErrors.push({ fadeMutations })
  // A manually scrolled reader must not be pulled back down when the dock grows.
  viewport.scrollTop = viewport.scrollHeight * .4
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }))
  viewport.dispatchEvent(new Event("scroll", { bubbles: true }))
  await paint()
  const manualTop = viewport.scrollTop, viewportHeight = viewport.clientHeight
  nativeSet.call(textarea, "Draft line\n".repeat(12))
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  await paint(); await paint()
  const manualPreserved = Math.abs(viewport.scrollTop - manualTop) <= 1 && viewport.clientHeight === viewportHeight
  const output = document.createElement("pre")
  output.id = "first-send-result"
  output.style.cssText = "position:fixed;inset:0 auto auto 0;z-index:9999;color:white;background:#111;max-height:60vh;overflow:auto;font:13px monospace"
  const failed = samples.filter(sample => !sample.visible)
  output.textContent = JSON.stringify({ pass: !failed.length && manualPreserved && !scrollErrors.length, failed, manualPreserved, scrollErrors, last: samples.at(-1) }, null, 2)
  document.body.append(output)
  document.documentElement.dataset.firstSendResult = output.textContent
  if (failed.length || !manualPreserved) throw Error("First Send visibility or manual-scroll regression")
}
void verify()
