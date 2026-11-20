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
    expect(text).toContain("**ToolCatalog**")
    expect(text).toContain("**Execute**")
    const embedded = text.match(/```json\n([\s\S]*?)\n```/)?.[1]
    if (guide === guides[0]) {
      // Desktop embeds complete schemas, not the retired hand-maintained list.
      expect(embedded).toBeDefined()
      expect(JSON.parse(embedded!)).toEqual(definitions)
    } else {
      expect(text).toContain("The `standard` group includes")
      for (const name of registered) expect(text).toContain(`\`${name}\``)
    }
  }
})
