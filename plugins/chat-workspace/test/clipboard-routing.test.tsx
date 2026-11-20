import { expect, test } from "bun:test"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"

test("every copyable tool receives the caller-owned clipboard operation", () => {
  const copyText = async (_text: string) => {}
  const cases = [
    renderTool("edit", { path: "src/a.ts", oldContent: "old", newContent: "new" },
      undefined, undefined, copyText),
    renderTool("write", { path: "src/b.ts", content: "written" },
      undefined, undefined, copyText),
    renderTool("shell", { command: "node --version", output: "v24" },
      undefined, undefined, copyText),
    renderTool("Shell", { command: "python --version", output: "Python" },
      undefined, undefined, copyText),
    renderTool("TerminalRun", { action: "run", arguments: { command: "node" },
      result: { output: "ok" }, success: true }, undefined, undefined, copyText),
    renderTool("TerminalWrite", { action: "write", arguments: { command: "echo hi" },
      result: { output: "hi" }, success: true }, undefined, undefined, copyText),
    renderTool("TerminalManager", { action: "manager", arguments: { terminalId: "t1" },
      result: { commands: [] }, success: true }, undefined, undefined, copyText),
  ]
  for (const component of cases) {
    expect((component.props as { copyText?: typeof copyText }).copyText).toBe(copyText)
  }
})
