import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { WorkDurationRow } from "../../../package/chat-ui-react/src/presentation/chat_container/work_duration.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { selectionCore, createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"

test("one mounted work clock changes from running to native EOF to DB-sealed footer", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"] as const
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "window" ? win
        : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
          : win[name as keyof Window],
  })
  const element = document.createElement("div")
  document.body.append(element)
  const root = createRoot(element)
  const startAtMs = Date.now() - 9000
  const endedAtMs = startAtMs + 7000
  const actions = { onCopySession: async () => {}, onRateSession: async () => {} }
  try {
    await act(async () => root.render(<WorkDurationRow startAtMs={startAtMs}
      sendId="send-a" {...actions}/>))
    expect(element.querySelector('[data-duration-mode="approximate"]')).not.toBeNull()
    expect(element.textContent).toContain("Đang làm việc trong khoảng")
    expect(element.querySelector(".chat-work-duration__actions")).toBeNull()

    await act(async () => root.render(<WorkDurationRow startAtMs={startAtMs}
      endedAtMs={endedAtMs} sendId="send-a" {...actions}/>))
    expect(element.querySelector('[data-duration-mode="finalizing"]')).not.toBeNull()
    expect(element.textContent).toContain("Đang chốt phiên · 7s")
    expect(element.querySelector(".chat-work-duration__actions")).toBeNull()

    await act(async () => root.render(<WorkDurationRow startAtMs={startAtMs}
      endedAtMs={endedAtMs} finalized sendId="send-a" {...actions}/>))
    expect(element.querySelector('[data-duration-mode="finalized"]')).not.toBeNull()
    expect(element.textContent).toBe("7s")
    expect(element.querySelector(".chat-work-duration__icon")).not.toBeNull()
    expect(element.querySelector('[aria-label="Sao chép phiên"]')).not.toBeNull()
    expect(element.querySelector('[aria-label="Thích phiên này"]')).not.toBeNull()
    expect(element.querySelector('[aria-label="Không thích phiên này"]')).not.toBeNull()

    await act(async () => root.render(<WorkDurationRow startAtMs={Date.now() - 1000}
      sendId="send-b" {...actions}/>))
    expect(element.querySelector('[data-duration-mode="approximate"]')).not.toBeNull()
    expect(element.querySelector(".chat-work-duration__actions")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})

test("mounted transcript keeps a clock through native EOF and late visual stream frames until native duration arrives", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
        : name === "requestAnimationFrame" ? (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0)
          : name === "cancelAnimationFrame" ? (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
            : name === "ResizeObserver" ? class { observe() {}; disconnect() {}; unobserve() {} }
              : win[name as keyof Window] })
  const host = document.createElement("div"), root = createRoot(host)
  document.body.append(host)
  const sendId = "native-send", started = Date.now() - 9000
  const user = { id: sendId, inputId: sendId, type: "user" as const,
    content: "Chạy tool", timestampMs: started, activeSessionId: sendId }
  const reply = { id: "answer", type: "reply" as const, sendId, activeSessionId: sendId,
    content: "Đang viết", tokenStream: { ownerId: "stream", frame: 1 } }
  const buffer = createChatRenderBuffer([user, reply])
  const render = async (active: boolean) => act(async () => { root.render(<ChatContainer
    selectionCore={selectionCore} conversationId="conversation" renderBuffer={buffer}
    inputBuffer={{ push() {} }} streamAnimation="flowtoken-fade"
    activeSession={active ? { sendId, startedAtMs: started, prompt: "Chạy tool" } : null}/>);
    await Bun.sleep(5) })
  try {
    await render(true)
    expect(host.querySelectorAll('[data-duration-mode="approximate"]')).toHaveLength(1)
    // Native settles activeSession and the user marker before its duration row
    // is projected. React's last streamed reply still has a mounted fade.
    await act(async () => { buffer.reconcileSnapshot([
      { ...user, activeSessionId: undefined },
      { ...reply, activeSessionId: undefined, tokenStream: undefined },
    ]) })
    await render(false)
    expect(host.querySelectorAll(".chat-work-duration")).toHaveLength(1)
    expect(host.querySelectorAll('[data-duration-mode="approximate"]')).toHaveLength(1)
    await act(async () => { buffer.append([{ id: "late-reply", type: "reply", content: "đã xong" }]) })
    expect(host.querySelectorAll(".chat-work-duration")).toHaveLength(1)
    const duration = { id: "duration", type: "session_duration" as const, sendId,
      firstAiRowAtMs: started + 2000, sendStartedAtMs: started,
      sessionEndedAtMs: started + 8000 }
    await act(async () => { buffer.append([duration]) })
    expect(host.querySelectorAll('[data-duration-mode="finalizing"]')).toHaveLength(1)
    expect(host.querySelector('[data-duration-mode="approximate"]')).toBeNull()
    expect(host.innerHTML.indexOf('data-row-id="late-reply"')).toBeLessThan(
      host.innerHTML.indexOf('data-duration-mode="finalizing"'))
    // A final presentation frame can reach the UI after native EOF: its
    // native duration stays the one true clock and follows the visible tail.
    await act(async () => { buffer.append([{ id: "post-eof-fragment", type: "reply", content: "trả lời cuối" }]) })
    expect(host.innerHTML.indexOf('data-row-id="post-eof-fragment"')).toBeLessThan(
      host.innerHTML.indexOf('data-duration-mode="finalizing"'))
    expect(host.querySelectorAll(".chat-work-duration")).toHaveLength(1)
    await act(async () => {
      buffer.update("duration", { ...duration, finalized: true })
      await Bun.sleep(30)
    })
    expect(host.querySelectorAll('[data-duration-mode="finalized"]')).toHaveLength(1)
    expect(host.querySelectorAll(".chat-work-duration")).toHaveLength(1)
    await act(async () => { buffer.reconcileSnapshot([
      { id: "next-user", type: "user", inputId: "next-user", content: "Tin tiếp theo" },
    ]) })
    await render(false)
    expect(host.querySelector(".chat-work-duration")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
