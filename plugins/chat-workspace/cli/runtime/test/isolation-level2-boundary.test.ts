import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"

const sourceRoot = resolve(import.meta.dir, "../src")

async function sourceFiles(folder: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) found.push(...await sourceFiles(path))
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
      found.push(path)
  }
  return found
}

test("Host never statically or dynamically imports TUI implementation", async () => {
  const violations: string[] = []
  for (const file of await sourceFiles(sourceRoot)) {
    const contents = await readFile(file, "utf8")
    // Resolving an executable child entry path is allowed, importing UI
    // implementation into the Host process is not.
    if (/(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["'][^"']*plugins\/tui/.test(contents)
      || /import\s*\(\s*["'][^"']*plugins\/tui/.test(contents))
      violations.push(file)
  }
  expect(violations).toEqual([])
})

test("Host and ChatContainer exchange computer-use state only over their Message Hub contract", async () => {
  const tuiRoot = resolve(import.meta.dir, "../../tui/src")
  const uiRoot = resolve(import.meta.dir, "../../../src")
  const violations: string[] = []
  for (const file of await sourceFiles(sourceRoot)) {
    const contents = await readFile(file, "utf8")
    if (/(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["'][^"']*plugins\/ui\//.test(contents)
      || /import\s*\(\s*["'][^"']*plugins\/ui\//.test(contents)) violations.push(file)
  }
  for (const root of [tuiRoot, uiRoot]) {
    for (const file of await sourceFiles(root)) {
      const contents = await readFile(file, "utf8")
      if (/(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["'][^"']*host\/cliV2\//.test(contents)
        || /import\s*\(\s*["'][^"']*host\/cliV2\//.test(contents)) violations.push(file)
    }
  }
  expect(violations).toEqual([])
})

test("CLI never loads plugins directly, including through private capability adapters", async () => {
  const violations: string[] = []
  for (const file of await sourceFiles(sourceRoot)) {
    const contents = await readFile(file, "utf8")
    if (/\bnew\s+PluginRegistry\s*\(/.test(contents)
      || /import\s*\{[^}]*\bPluginRegistry\b[^}]*\}\s*from\s*["']@hh\/plugin-loader/.test(contents))
      violations.push(file)
  }
  expect(violations).toEqual([])
})

test("Host does not import plugin-loader types, functions or runtime", async () => {
  const violations: string[] = []
  for (const file of await sourceFiles(sourceRoot)) {
    const contents = await readFile(file, "utf8")
    if (/(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["']@hh\/plugin-loader["']/.test(contents)
      || /import\s*\(\s*["']@hh\/plugin-loader["']/.test(contents))
      violations.push(file)
  }
  expect(violations).toEqual([])
})

test("UI has its own process entrypoint and Host only launches it by executable path", async () => {
  const host = await readFile(join(sourceRoot, "package/host_chat.public.ts"), "utf8")
  const ui = await readFile(resolve(import.meta.dir, "../../tui/src/chat_container/container.public.tsx"), "utf8")
  expect(host).toContain('spawn(process.execPath')
  expect(host).toContain('HH_TUI_HUB_ENDPOINT')
  expect(ui).toContain('createTuiHubRuntime')
  expect(ui).toContain('createChatContainer')
  expect(host).not.toContain('createChatContainer(')
  expect(host).not.toContain('createChatRenderBuffer(')
})
