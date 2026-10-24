import { test, expect } from "bun:test"
import { canReuseExtensionPanel } from "../src/extension_panel_reuse.js"

const git = { id: "github", capability: "panel.right" }
const web = { id: "chatgpt-web", capability: "models.register" }
const codex = { id: "codex-gateway", capability: "models.register" }

test("Git panel survives conversation changes inside the same repository", () => {
  const panel = { extensionId: "github", repositoryPath: "D:/work/project-a" }
  expect(canReuseExtensionPanel(panel, git, "D:/work/project-a")).toBe(true)
  expect(canReuseExtensionPanel(panel, git, "D:/work/./project-a")).toBe(true)
  expect(canReuseExtensionPanel(panel, git, "D:/work/project-b")).toBe(false)
  expect(canReuseExtensionPanel(panel, git)).toBe(false)
})

test("ChatGPT Web and Codex retain their panel across conversations and repositories", () => {
  for (const extension of [web, codex]) {
    const mounted = { extensionId: extension.id, repositoryPath: "D:/work/project-a" }
    expect(canReuseExtensionPanel(mounted, extension)).toBe(true)
    expect(canReuseExtensionPanel(mounted, extension, "D:/work/project-b")).toBe(true)
    expect(canReuseExtensionPanel(mounted, extension, "D:/another/root")).toBe(true)
  }
})

test("reuse never crosses extension identity or reuses an unmounted panel", () => {
  const mounted = { extensionId: "github", repositoryPath: "D:/work/project-a" }
  expect(canReuseExtensionPanel(null, git, mounted.repositoryPath)).toBe(false)
  expect(canReuseExtensionPanel(mounted, web, mounted.repositoryPath)).toBe(false)
  expect(canReuseExtensionPanel(mounted, codex, mounted.repositoryPath)).toBe(false)
  expect(canReuseExtensionPanel({ ...mounted, extensionId: "chatgpt-web" }, git,
    mounted.repositoryPath)).toBe(false)
})
