import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { buildContextPrompt } from "../src/lib/context-prompt-api.js"

test("Host constructs static prompt separately from user message and DB", async () => {
  const [workspaceActiveTemplate, guideToolPrompt] = await Promise.all([
    readFile(resolve(import.meta.dir, "../src/prompt/WORKSPACE_ACTIVE.md"), "utf8"),
    readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8"),
  ])
  const value = buildContextPrompt({
    workspacePath: "D:/my workspace", workspaceActiveTemplate, guideToolPrompt,
  })
  expect(value).toContain("D:/my workspace")
  expect(value).toContain("Terminal")
  expect(value).toContain("Running graphical applications and GUI tests")
  expect(value).toContain("Verify startup")
  expect(value).toContain("Execute relevant tests")
  expect(value).toContain("Inspect visuals when possible")
  expect(value).not.toContain("Start-Process -FilePath 'pwsh.exe'")
  expect(value).not.toContain("{{WORKSPACE_PATH}}")
})

test("GUI guidance requires submitted input and distinguishes shell from GUI processes", async () => {
  const guide = await readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8")
  expect(guide).toContain(String.raw`TerminalRun({"command":"python app.py"})`)
  expect(guide).toContain(String.raw`TerminalWrite({"terminalId":"<returned terminalId>","command":"echo ready"})`)
  expect(guide).not.toContain(String.raw`"action":"run"`)
  expect(guide).not.toContain(String.raw`"action":"write"`)
  expect(guide).toContain("automatically")
  expect(guide).toContain("input echo")
  expect(guide).toContain("The PID from")
  expect(guide).toContain("interactive shell")
  expect(guide).toContain("does not prove execution")
  expect(guide).toContain("Do not infer a sandbox limitation")
})

test("Terminal examples use only parameters advertised by the tool definitions", async () => {
  const guide = await readFile(resolve(import.meta.dir, "../src/prompt/GUIDE_TOOL.md"), "utf8")
  const definitions: Array<{ function: { name: string; parameters: {
    required: string[]; properties: Record<string, unknown>
  } } }> = JSON.parse(await readFile(resolve(import.meta.dir,
    "../../../package/sessions_v2/config/tool_definitions.json"), "utf8"))
  const examples = [...guide.matchAll(/`(TerminalRun|TerminalWrite)\((\{[^`]+\})\)`/g)]
  expect(examples).toHaveLength(2)
  for (const [, name, raw] of examples) {
    const definition = definitions.find((entry) => entry.function.name === name)
    expect(definition).toBeDefined()
    if (!definition) throw new Error("Terminal V2 definition not found")
    const input = JSON.parse(raw)
    for (const required of definition.function.parameters.required) expect(input).toHaveProperty(required)
    for (const key of Object.keys(input)) expect(definition.function.parameters.properties).toHaveProperty(key)
  }
})

test("Host fixed context builder fails on missing workspace/template", () => {
  expect(() => buildContextPrompt({
    workspacePath: "", workspaceActiveTemplate: "{{WORKSPACE_PATH}}", guideToolPrompt: "Tools",
  })).toThrow("workspacePath")
  expect(() => buildContextPrompt({
    workspacePath: "D:/repo", workspaceActiveTemplate: "missing", guideToolPrompt: "Tools",
  })).toThrow("workspaceActiveTemplate")
})
