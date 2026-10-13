import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderTool } from "../src/tool_renderer.js"
import { toolFixtures } from "../demo/tool-fixtures.js"
import { validateComposerItems } from "../src/chat_container/composer_state.js"
import { createChatContextUsageBuffer } from "../src/chat_container/buffers.js"

const root = resolve(import.meta.dir, "../../tui/src")
const tuiDispatcher = readFileSync(resolve(root, "tool_renderer.tsx"), "utf8")

test("renderer dispatch covers every tool name declared by TUI", () => {
  const tuiNames = [...tuiDispatcher.matchAll(/^    case "([^"]+)":/gm)].map((match) => match[1])
  const uiDispatcher = readFileSync(resolve(import.meta.dir, "../src/tool_renderer.tsx"), "utf8")
  expect(tuiNames.length).toBeGreaterThan(15)
  for (const name of tuiNames) {
    expect(uiDispatcher.includes(`case "${name}":`)).toBe(true)
    expect(toolFixtures.some((item) => item.type === "tool" && item.name === name)).toBe(true)
  }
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
