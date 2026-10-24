import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "../../..")
const definitions = JSON.parse(readFileSync(resolve(root,
  "package/tools/src/tool_groups/standard.json"), "utf8")) as
  { function: { name: string } }[]
const registered = definitions.map(item => item.function.name)
const guides = [
  resolve(root, "package/chat-workspace/src/prompt/GUIDE_TOOL.md"),
  resolve(root, "plugins/chat-workspace/cli/runtime/src/prompt/GUIDE_TOOL.md"),
]

test("model-facing tool guide agrees with registered standard definitions", () => {
  expect(registered).not.toContain("Shell")
  for (const guide of guides) {
    const text = readFileSync(guide, "utf8").replace(/\r\n/g, "\n")
    const standard = text.match(/^- `standard`: ([\s\S]*?)(?=\n\n)/m)?.[1]
    expect(standard).toBeDefined()
    const listed = [...(standard ?? "").matchAll(/`([a-zA-Z_][\w]*)`/g)]
      .map(match => match[1])
      .filter(name => name !== "standard")
    expect([...listed].sort()).toEqual([...registered].sort())
  }
})
