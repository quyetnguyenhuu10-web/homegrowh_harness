import { test, expect } from "bun:test"
import { canReuseExtensionPanel } from "../src/extension_panel_reuse.js"

const git = { id: "github", capability: "panel.right" }
const codex = { id: "codex-gateway", capability: "models.register" }

test("Git panel survives conversation changes inside the same repository", () => {
  const panel = { extensionId: "github", repositoryPath: "D:/work/project-a" }
  expect(canReuseExtensionPanel(panel, git, "D:/work/project-a")).toBe(true)
  expect(canReuseExtensionPanel(panel, git, "D:/work/./project-a")).toBe(true)
  expect(canReuseExtensionPanel(panel, git, "D:/work/project-b")).toBe(false)
  expect(canReuseExtensionPanel(panel, git)).toBe(false)
})

test("Codex retains its panel across conversations and repositories", () => {
  for (const extension of [codex]) {
    const mounted = { extensionId: extension.id, repositoryPath: "D:/work/project-a" }
    expect(canReuseExtensionPanel(mounted, extension)).toBe(true)
    expect(canReuseExtensionPanel(mounted, extension, "D:/work/project-b")).toBe(true)
    expect(canReuseExtensionPanel(mounted, extension, "D:/another/root")).toBe(true)
  }
})

test("reuse never crosses extension identity or reuses an unmounted panel", () => {
  const mounted = { extensionId: "github", repositoryPath: "D:/work/project-a" }
  expect(canReuseExtensionPanel(null, git, mounted.repositoryPath)).toBe(false)
  expect(canReuseExtensionPanel(mounted, codex, mounted.repositoryPath)).toBe(false)
  expect(canReuseExtensionPanel({ ...mounted, extensionId: "codex-gateway" }, git,
    mounted.repositoryPath)).toBe(false)
})
