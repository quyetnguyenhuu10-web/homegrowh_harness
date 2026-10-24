import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { extname, join, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "../../../package/chat-workspace/src/presentation")

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? sourceFiles(path)
      : entry.isFile() && [".ts", ".tsx"].includes(extname(path)) ? [path] : []
  })
}

test("UI public payload contract never imports its renderers", () => {
  const toolTypes = readFileSync(join(root, "tool_renderer.types.ts"), "utf8")
  const chatTypes = readFileSync(join(root, "chat_container/types.ts"), "utf8")
  expect(toolTypes).not.toMatch(/(?:^|\n)import\s/m)
  expect(chatTypes).toContain("../tool_renderer.types.js")
  expect(chatTypes).not.toContain("../tool_renderer.public.js")
})

test("tool leaves cannot import other tool renderers or Public", () => {
  for (const path of sourceFiles(join(root, "tools"))) {
    const file = relative(root, path).replace(/\\/g, "/")
    const imports = [...readFileSync(path, "utf8").matchAll(/from\s+["']([^"']+)["']/g)]
      .map(match => match[1])
    if (file.includes(".shared_leaf.")) {
      expect(imports.filter(value => value.includes(".shared_leaf.") || value.includes(".public."))).toEqual([])
    }
    if (!file.split("/").at(-1)?.startsWith("render_")) continue
    expect(imports.filter(value => /\/render_[^/]+\.js$/.test(value)
      || value.includes(".public."))).toEqual([])
  }
})

test("composition roots and independent tool renderers are named by their owners", () => {
  const files = sourceFiles(root)
  for (const name of ["tool_renderer", "chat_container/container", "chat_container/composer",
    "menu_model/menu", "error_banner/banner", "navigation/navigation"]) {
    expect(files).toContain(join(root, name + ".public.tsx"))
  }
  for (const entry of readdirSync(join(root, "tools"), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "diff") continue
    expect(readdirSync(join(root, "tools", entry.name))
      .some(name => name.startsWith("render_") && name.endsWith(".tsx"))).toBe(true)
  }
})
