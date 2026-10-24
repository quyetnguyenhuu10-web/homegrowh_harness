import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { buildContextPrompt } from "../src/lib/context-prompt-api.js"

test("Host includes only a concise tool catalog in fixed context", async () => {
  const [workspaceActiveTemplate, guideToolPrompt] = await Promise.all([
    readFile(resolve(import.meta.dir, "../src/prompt/WORKSPACE_ACTIVE.md"), "utf8"),
    readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8"),
  ])
  const prompt = buildContextPrompt({
    workspacePath: "D:/my workspace", workspaceActiveTemplate, guideToolPrompt,
  })
  expect(prompt).toContain("D:/my workspace")
  expect(prompt).toContain('LoadTool({"group":"standard"})')
  expect(prompt).toContain("ComputerScanWindows")
  expect(prompt).not.toContain("STANDARD_TOOL_AGENT.md")
  expect(prompt).not.toContain("Running graphical applications and GUI tests")
  expect(prompt).not.toContain("{{WORKSPACE_PATH}}")
})

test("GUIDE_TOOL briefly enumerates every tool in the configured JSON groups", async () => {
  const guide = await readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8")
  const base = resolve(import.meta.dir, "../../../../../package/tools/src")
  const names = async (path: string): Promise<string[]> => {
    const defs: Array<{ function: { name: string } }> = JSON.parse(await readFile(resolve(base, path), "utf8"))
    return defs.map(def => def.function.name)
  }
  expect(await names("tool_definitions.json")).toEqual([
    "RequestWorkspaceAccess", "LoadTool", "ListMcp", "LoadMcp",
    "ExtensionDeploy", "ExtensionList", "ExtensionOpen",
  ])
  for (const group of ["standard", "computer_use"]) {
    expect(guide).toContain(`\`${group}\``)
    for (const name of await names(`tool_groups/${group}.json`)) {
      expect(guide).toContain(`\`${name}\``)
    }
  }
  // The complete Computer Use tool names are intentional: a shorthand group
  // expression is not an actual tool name the model can invoke.
  expect(guide.length).toBeLessThan(5000)
  expect(guide).not.toContain("STANDARD_TOOL_AGENT.md")
})

test("Host fixed context builder fails on missing workspace/template", () => {
  expect(() => buildContextPrompt({
    workspacePath: "", workspaceActiveTemplate: "{{WORKSPACE_PATH}}", guideToolPrompt: "Tools",
  })).toThrow("workspacePath")
  expect(() => buildContextPrompt({
    workspacePath: "D:/repo", workspaceActiveTemplate: "missing", guideToolPrompt: "Tools",
  })).toThrow("workspaceActiveTemplate")
})
