import { selectionCore } from '../../../../workspace-frontend/src/ui/presentation.public.js'
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatActivityBuffer, createChatRenderBuffer } from "../../../../workspace-frontend/src/ui/presentation.public.js"

const output = Array.from({ length: 35 }, (_, index) =>
  `plugins/chat-workspace/private/database/src/file_${index}.ts:import type { RuntimeEvent } from "./types.js";`).join("\n")
// Actual pipe-backed test runners can emit OpenTUI's capability probes even
// though they have no PTY. The unpaired alt-screen enters used to blank the UI.
const roguePipeOutput = "\x1b[32mPIPE_COLOR_SENTINEL\x1b[0m\r\n"
  + ("\x1b[s\x1b[6n\x1b[H\x1b[?1049h\x1b[?25l\x1b]10;?\x07\x1bP+q4d73\x1b\\").repeat(12)

const buffer = createChatRenderBuffer([
  { id: "terminal", type: "tool", name: "TerminalRun",
    payload: { action: "run", arguments: { command: "rg RuntimeEvent" },
      result: { output, terminalId: "term-layout" }, success: true },
    lifecycle: { status: "completed", startedAtMs: 10, finishedAtMs: 2000 } },
  { id: "read", type: "tool", name: "read",
    payload: { path: "plugins/chat-workspace/private/database/src/projection.ts", offset: 1, limit: 90 } },
  { id: "shell", type: "tool", name: "Shell",
    payload: { command: "rg file_", output },
    lifecycle: { status: "completed", startedAtMs: 10, finishedAtMs: 2000 } },
  { id: "terminal-write-short", type: "tool", name: "TerminalWrite",
    payload: { action: "write", arguments: { command: "echo short", terminalId: "term-layout" },
      result: { output: "alpha\nbeta", terminalId: "term-layout" }, success: true } },
  { id: "terminal-write-long", type: "tool", name: "TerminalWrite",
    payload: { action: "write", arguments: { command: "echo long", terminalId: "term-layout" },
      result: { output: "A".repeat(240), terminalId: "term-layout" }, success: true } },
  { id: "terminal-run-pipe-probes", type: "tool", name: "TerminalRun",
    payload: { action: "run", arguments: { command: "bun test --no-pty", pty: false },
      result: { terminalId: "term-pipe", pty: false, exitCode: 1 },
      stream: { ansiBase64: btoa(String.fromCharCode(...new TextEncoder().encode(roguePipeOutput))),
        completed: true }, success: true } },
])

createRoot(document.getElementById("root")!).render(
  <ChatContainer selectionCore={selectionCore} renderBuffer={buffer} activityBuffer={createChatActivityBuffer("Đang gọi mô hình")}
    composerItems={[]} inputBuffer={{ push() {} }} scrollMode="tui"/>,
)
