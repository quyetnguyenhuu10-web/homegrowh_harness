/** @jsxImportSource @opentui/solid */
// Standalone UI demo. Does not spawn a PTY or connect to Session V2.
import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { createTerminalDisplayBuffer, createTerminalRequestBuffer } from "./buffers.js"
import { TerminalWorkspace } from "./panel.js"

const displayBuffer = createTerminalDisplayBuffer()
const encoder = new TextEncoder()
const send = (terminalId: string, bytes: Uint8Array) => {
  displayBuffer.push({ type: "output", terminalId, bytes })
}
const write = (terminalId: string, text: string) => send(terminalId, encoder.encode(text))
const requestBuffer = createTerminalRequestBuffer(request => {
  if (request.type === "input" && request.source === "input") {
    // Simple local echo for UI exploration, not a terminal shell.
    send(request.terminalId, request.bytes)
  }
})

const renderer = await createCliRenderer({
  targetFps: 30,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})
await render(() => (
  <TerminalWorkspace
    displayBuffer={displayBuffer}
    requestBuffer={requestBuffer}
    chat={
      <box width="100%" height="100%" flexDirection="column" padding={2}>
        <text fg="#e8ecf4">ChatContainer (mock)</text>
        <text fg="#8995a6">Terminal Panel đứng độc lập. Không gọi Session, ConPTY hay Send.</text>
        <text fg="#8995a6">Nhấn tab bên phải, nhấn vào terminal để gõ; ◀ để thu panel.</text>
        <text fg="#8995a6">Demo echo, không phải PowerShell thật.</text>
      </box>
    }
  />
), renderer)

if (!Bun.argv.includes("--empty")) {
  displayBuffer.push({ type: "replace", terminals: [
    { terminalId: "term-demo-01", status: "running", pid: 101 },
    { terminalId: "term-demo-02", status: "running", pid: 102 },
  ] })
  setTimeout(() => {
    write("term-demo-01", "\x1b[32mWelcome to EmbeddedTerminalRenderable\x1b[0m\r\nPS D:\\tools> ")
    write("term-demo-02", "\x1b[36mNative VT emulator\x1b[0m\r\n$ ")
  }, 200)
  let position = 0
  const chars = "|/-\\"
  const timer = setInterval(() => {
    write("term-demo-02", `\r\x1b[33mStreaming ${chars[position++ % chars.length]}\x1b[0m\x1b[K`)
  }, 130)
  renderer.on("destroy", () => clearInterval(timer))
}
