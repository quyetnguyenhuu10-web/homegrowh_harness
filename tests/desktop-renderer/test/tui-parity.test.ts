import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { toolFixtures } from "../demo/tool-fixtures.js"
import { validateComposerItems } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { createChatContextUsageBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"

const root = resolve(import.meta.dir, "../../../plugins/chat-workspace/cli/tui/src")
const tuiDispatcher = readFileSync(resolve(root, "chat_container/container.public.tsx"), "utf8")
const tuiTypes = readFileSync(resolve(root, "tool_renderer.types.ts"), "utf8")

test("UI's supported tool names retain their equivalent TUI dispatch cases", () => {
  const tuiNames = new Set([...tuiDispatcher.matchAll(/^    case "([^"]+)":/gm)].map((match) => match[1]))
  const uiDispatcher = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/container.public.tsx"), "utf8")
  const uiNames = [...uiDispatcher.matchAll(/^    case "([^"]+)":/gm)].map((match) => match[1])
  expect(uiNames.length).toBeGreaterThan(15)
  for (const name of uiNames) {
    // The TUI dispatches individual Computer actions through isComputerActionName,
    // not through one switch case per Point/Element tool.
    const computerAction = name.startsWith("Computer")
      && (name.endsWith("Point") || name.endsWith("Element"))
      && name !== "ComputerListElements"
    // MCP aliases and native workspace approvals are Desktop-only renderers.
    // The standalone TUI does not own either interactive UI contract.
    if (name === "mcp" || name === "RequestWorkspaceAccess") continue
    expect(tuiNames.has(name) || computerAction && tuiDispatcher.includes("isComputerActionName")
      && tuiTypes.includes(`"${name}"`)).toBe(true)
  }
  for (const item of toolFixtures) if (item.type === "tool") expect(uiNames).toContain(item.name)
  expect(typeof renderTool).toBe("function")
})

test("composer refuses invalid ids, model catalogs and context", () => {
  expect(() => validateComposerItems([
    { id: "same", label: "A", options: [{ label: "a", value: "a" }] },
    { id: "same", label: "B", options: [{ label: "b", value: "b" }] },
  ])).toThrow(/duplicate composer item id/)
  expect(() => validateComposerItems([{
    kind: "model", id: "model", label: "Model",
    models: [{ model_id: "a", name: "One", provider: "P" }, { model_id: "a", name: "Two", provider: "P" }],
  }])).toThrow(/duplicate composer model id/)
  expect(() => validateComposerItems([{
    kind: "context_window", usageBuffer: createChatContextUsageBuffer({ used: 100, limit: 0 }),
  }])).toThrow(/context window limit/)
})
