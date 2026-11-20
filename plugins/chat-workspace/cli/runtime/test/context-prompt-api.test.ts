import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { buildContextPrompt } from "../src/lib/context-prompt-api.js"

test("Host context instructions are stable and contain no repository identity", async () => {
  const guideToolPrompt = await readFile(
    resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8",
  )
  const prompt = buildContextPrompt({ guideToolPrompt })
  expect(prompt).toBe(guideToolPrompt.trim())
  expect(prompt).toContain("SessionPermissions")
  expect(prompt).toContain("Execute")
  expect(prompt).not.toContain("D:/my workspace")
  expect(prompt).not.toContain("STANDARD_TOOL_AGENT.md")
  expect(prompt).not.toContain("{{WORKSPACE_PATH}}")
})

test("GUIDE_TOOL remains concise and uses ToolCatalog for optional native schemas", async () => {
  const guide = await readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8")
  const base = resolve(import.meta.dir, "../../../../../package/tools/src")
  const names = async (path: string): Promise<string[]> => {
    const defs: Array<{ function: { name: string } }> = JSON.parse(await readFile(resolve(base, path), "utf8"))
    return defs.map(def => def.function.name)
  }
  expect(await names("tool_definitions.json")).toEqual([
    "ToolCatalog", "Execute",
  ])
  for (const group of ["standard", "computer_use", "extension"]) {
    expect(guide).toContain(group)
    expect((await names(`tool_groups/${group}.json`)).length).toBeGreaterThan(0)
  }
  // Schemas stay in the tool definition files; no need to copy all of them
  // into the system instructions or insert dynamic repository identity.
  expect(guide).toContain("ToolCatalog")
  expect(guide).toContain("SessionPermissions")
  expect(guide.length).toBeLessThan(5000)
  expect(guide).not.toContain("STANDARD_TOOL_AGENT.md")
})

test("Host fixed context builder rejects empty guide", () => {
  expect(() => buildContextPrompt({
    guideToolPrompt: "",
  })).toThrow("guideToolPrompt")
})
