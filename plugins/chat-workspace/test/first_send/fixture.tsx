import { selectionCore } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../../package/chat-workspace/src/ui/presentation.public.js"
import type { ActiveConversationSession } from "../../../../package/chat-ui-react/src/presentation/navigation/activity.public.js"

function Fixture() {
  const buffer = useMemo(() => createChatRenderBuffer(Array.from({ length: 20 }, (_, index) => ({
    id: `old-${index}`, type: "reply" as const, content: "Existing conversation paragraph.\n\n".repeat(5),
  }))), [])
  const [session, setSession] = useState<ActiveConversationSession | null>(null)
  return <ChatContainer selectionCore={selectionCore} renderBuffer={buffer} activeSession={session}
    composerItems={[{ kind: "model", id: "model_id", label: "Model",
      models: [{ model_id: "fixture-model", name: "Fixture Model", provider: "fixture" }] }]}
    scrollMode="tui" inputBuffer={{ push(input) {
      if (input.type !== "send") return
      // Production calls beginPending synchronously with the optimistic Send:
      // its work-duration clock must begin NOW, not 80ms after a Host reply.
      setSession({ sendId: input.id, prompt: input.text, startedAtMs: Date.now() })
      buffer.push({ id: input.id, type: "user", content: input.text })
      // Simulate the real optimistic -> authoritative echo and subsequent
      // resync replacing the mounted window while the Send follows the tail.
      setTimeout(() => {
        buffer.reconcileSnapshot(buffer.snapshot().map(row =>
          row.id === input.id ? { ...row, id: `saved:${input.id}`, inputId: input.id } : row))
      }, 25)
      setTimeout(() => {
        buffer.reconcileSnapshot(buffer.snapshot())
      }, 125)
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
  // Sending from an older reading position is an explicit request to follow
  // the new user message, not to restore that old anchor during Host echoes.
  const beforeSend = document.querySelector<HTMLDivElement>(".chat-transcript")!
  beforeSend.scrollTop = beforeSend.scrollHeight * .4
  beforeSend.dispatchEvent(new Event("scroll", { bubbles: true }))
  await paint()
  const send = document.querySelector<HTMLButtonElement>(".chat-composer__send")!
  if (send.disabled) throw Error("Fixture model/input did not enable the Send button")
  send.click()
  const samples = []
  const newestUser = () => [...document.querySelectorAll<HTMLElement>(".transcript-row--user")].at(-1)
  for (let frame = 0; frame < 40; frame++) {
    await new Promise<void>(done => requestAnimationFrame(() => done()))
    const user = newestUser()
    const dock = document.querySelector<HTMLElement>(".chat-composer-dock")!
    const viewport = document.querySelector<HTMLElement>(".chat-transcript")!
    if (!user || document.querySelector(".activity-row")) throw Error("User row missing or obsolete activity row restored")
    const rect = user.getBoundingClientRect(), overlay = dock.getBoundingClientRect()
    samples.push({ frame, text: user.textContent, userBottom: rect.bottom, dockTop: overlay.top,
      visible: rect.bottom <= overlay.top && rect.top >= viewport.getBoundingClientRect().top,
      top: viewport.scrollTop, max: viewport.scrollHeight - viewport.clientHeight,
      clearance: getComputedStyle(viewport.firstElementChild!).paddingBottom })
  }
  const user = newestUser()!
  const viewport = document.querySelector<HTMLElement>(".chat-transcript")!
  const userOrigin = user.getBoundingClientRect().top + viewport.scrollTop
  const scrollErrors: unknown[] = []
  let fadeMutations = 0
  const fadeObserver = new MutationObserver(records => { fadeMutations += records.length })
  fadeObserver.observe(viewport, { attributes: true, attributeFilter: ["data-shadow-bottom"] })
  for (let frame = 0; frame < 72; frame++) {
    const before = viewport.scrollTop
    const deltaY = Math.floor(frame / 18) % 2 === 0 ? -4 : 4
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }))
    const expected = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, before + deltaY))
    await new Promise<void>(done => requestAnimationFrame(() => done()))
    const rowDrift = user.getBoundingClientRect().top + viewport.scrollTop - userOrigin
    if (Math.abs(rowDrift) > .5 || Math.abs(viewport.scrollTop - expected) > 1
      || user !== newestUser() || document.querySelector(".activity-row"))
      scrollErrors.push({ frame, rowDrift, expected, actual: viewport.scrollTop })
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
  const bounced = samples.filter(sample => sample.frame > 1 && sample.max - sample.top > 1)
  output.textContent = JSON.stringify({ pass: !failed.length && !bounced.length && manualPreserved && !scrollErrors.length,
    failed, bounced, manualPreserved, scrollErrors, last: samples.at(-1) }, null, 2)
  document.body.append(output)
  document.documentElement.dataset.firstSendResult = output.textContent
  if (failed.length || bounced.length || !manualPreserved) throw Error("First Send visibility, bottom-follow or manual-scroll regression")
}
void verify().catch(cause => {
  if (!document.documentElement.dataset.firstSendResult)
    document.documentElement.dataset.firstSendResult = JSON.stringify({
      pass: false, error: cause instanceof Error ? cause.message : String(cause),
    })
  console.error(cause)
})
