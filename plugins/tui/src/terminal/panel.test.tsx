/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { EmbeddedTerminalRenderable } from "@opentui/core"
import { createTerminalDisplayBuffer, createTerminalRequestBuffer } from "./buffers.js"
import { TerminalWorkspace } from "./panel.js"
import type { TerminalRequest } from "./types.js"
import { createChatContainer, createChatRenderBuffer } from "../chat_container/index.js"

test("right terminal panel streams live output without replay or stopping ConPTY", async () => {
  const displayBuffer = createTerminalDisplayBuffer()
  const requests: TerminalRequest[] = []
  // Mock Host: deliver new bytes only. No UI output history is stored.
  const publish = (terminalId: string, text: string) => {
    const bytes = new TextEncoder().encode(text)
    displayBuffer.push({ type: "output", terminalId, bytes })
  }
  const requestBuffer = createTerminalRequestBuffer(request => {
    requests.push(request)
  })
  const ui = await testRender(() => (
    <TerminalWorkspace requestBuffer={requestBuffer} displayBuffer={displayBuffer}
      chat={<text>ChatContainer placeholder</text>} />
  ), { width: 150, height: 35 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("ChatContainer placeholder")
    expect(ui.captureCharFrame()).toContain("Không có terminal")

    displayBuffer.push({ type: "upsert", terminal: { terminalId: "term-001", pid: 100, status: "running" } })
    await ui.renderOnce()
    const first = ui.renderer.root.findDescendantById("hh-terminal-term-001") as EmbeddedTerminalRenderable
    expect(first).toBeInstanceOf(EmbeddedTerminalRenderable)
    expect(requests).toContainEqual({ type: "attach", terminalId: "term-001" })
    publish("term-001", "\x1b[32mREADY\x1b[0m\r\n")
    await ui.renderOnce()
    expect(first.screen().text).toContain("READY")
    first.onData?.(Uint8Array.of(3, 13), "input")
    expect(requests).toContainEqual({
      type: "input", terminalId: "term-001", bytes: Uint8Array.of(3, 13), source: "input",
    })
    first.onData?.(Uint8Array.of(27, 91, 48, 110), "response")
    expect(requests).toContainEqual({
      type: "input", terminalId: "term-001",
      bytes: Uint8Array.of(27, 91, 48, 110), source: "response",
    })

    displayBuffer.push({ type: "upsert", terminal: { terminalId: "term-002", pid: 200, status: "running" } })
    await ui.renderOnce()
    expect(requests.filter(request => request.type === "attach")).toHaveLength(1)
    publish("term-002", "before collapse\r\n") // Discarded: not attached.
    const secondTab = ui.renderer.root.findDescendantById("hh-terminal-tab-term-002")
    expect(secondTab).toBeDefined()
    await ui.mockMouse.click(secondTab!.screenX + 2, secondTab!.screenY + 1)
    await ui.renderOnce()
    await ui.renderOnce()
    const second = ui.renderer.root.findDescendantById("hh-terminal-term-002") as EmbeddedTerminalRenderable
    expect(second).toBeInstanceOf(EmbeddedTerminalRenderable)
    expect(requests).toContainEqual({ type: "detach", terminalId: "term-001" })
    expect(requests).toContainEqual({ type: "attach", terminalId: "term-002" })
    expect(second.screen().text).not.toContain("before collapse")
    publish("term-002", "new live output\r\n")
    await ui.renderOnce()
    const terminalRow = ui.captureCharFrame().split("\n").find(line => line.includes("new live output"))
    expect(terminalRow).toBeDefined()
    expect(terminalRow!.indexOf("new live output")).toBeGreaterThan(80)
    await ui.mockMouse.click(second.screenX + 8, second.screenY + 4)
    await ui.mockInput.typeText("abc")
    expect(requests.some(request => request.type === "input"
      && new TextDecoder().decode(request.bytes).includes("a"))).toBe(true)

    const toggle = ui.renderer.root.findDescendantById("hh-terminal-toggle")
    expect(toggle).toBeDefined()
    await ui.mockMouse.click(toggle!.screenX + 1, toggle!.screenY)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("new live output")
    expect(requests).toContainEqual({ type: "detach", terminalId: "term-002" })
    publish("term-002", "still running\r\n") // The PTY is still alive.
    await ui.mockMouse.click(toggle!.screenX + 1, toggle!.screenY)
    await ui.renderOnce()
    await ui.renderOnce()
    const resumed = ui.renderer.root.findDescendantById("hh-terminal-term-002") as EmbeddedTerminalRenderable
    expect(resumed.screen().text).not.toContain("still running")
    publish("term-002", "fresh\r\n")
    await ui.renderOnce()
    expect(resumed.screen().text).toContain("fresh")
    // The UI contract has no kill or chat-send request variant.
    expect(requests.filter(request => request.type === "attach")).toHaveLength(3)
  } finally {
    ui.renderer.destroy()
  }
})

test("terminal panel and real ChatContainer share one OpenTUI renderer", async () => {
  const displayBuffer = createTerminalDisplayBuffer()
  const requestBuffer = createTerminalRequestBuffer()
  const chatBuffer = createChatRenderBuffer([
    { id: "user-demo", type: "user", content: "HELLO_CHAT" },
  ])
  const ui = await testRender(() => (
    <TerminalWorkspace displayBuffer={displayBuffer} requestBuffer={requestBuffer}
      chat={createChatContainer({
        renderBuffer: chatBuffer,
        inputBuffer: { push() {} },
      })} />
  ), { width: 156, height: 32 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("HELLO_CHAT")
    expect(ui.captureCharFrame()).toContain("Không có terminal")
    displayBuffer.push({ type: "upsert", terminal: { terminalId: "embedded-real", status: "running" } })
    await ui.renderOnce()
    const terminal = ui.renderer.root.findDescendantById("hh-terminal-embedded-real")
    expect(terminal).toBeInstanceOf(EmbeddedTerminalRenderable)
    displayBuffer.push({ type: "output", terminalId: "embedded-real",
      bytes: new TextEncoder().encode("\x1b[32mNATIVE_VT_OK\x1b[0m\r\n") })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("NATIVE_VT_OK")
    expect(ui.captureCharFrame()).toContain("HELLO_CHAT")
  } finally {
    ui.renderer.destroy()
  }
})
