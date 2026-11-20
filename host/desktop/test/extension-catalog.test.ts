import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"

const base = resolve(import.meta.dir, "../../..", ".verify-audit")
test("TOML extension catalog installs, uninstalls, and restores without plugin UI imports", async () => {
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, "extensions-persist-"))
  const config = join(directory, "extension.toml")
  const profile = join(directory, "profile")
  await mkdir(profile)
  const document = [
    "version = 1",
    "",
    "[[extension]]",
    'id = "github"',
    'logic = "process"',
    'process_entry = "dist/plugin.cjs"',
    'process_order = "parallel"',
    'name = "Git View"',
    'version = "1.0"',
    'description = "Git diff"',
    'icon = "git"',
    'location = "Right Panel"',
    'capability = "panel.right"',
    'view = "right.panel"',
    'script = "embedded.js"',
    'style = "embedded.css"',
    "",
    "[[extension]]",
    'id = "sample"',
    'logic = "embedded"',
    'name = "Sample"',
    'version = "1.0"',
    'description = "Independent extension"',
    'icon = "package"',
    'location = "Right Panel"',
    'capability = "panel.sample"',
    'view = "right.panel"',
    'script = "sample.js"',
    'style = "sample.css"',
    "",
  ].join("\n")
  try {
    await writeFile(config, document)
    let catalog = await createExtensionCatalog(config, profile, testCatalogProtocol)
    expect((await catalog.list()).map(item => [item.id, item.installed]))
      .toEqual([["github", false], ["sample", false]])
    await catalog.install("sample")
    await catalog.install("github")
    await catalog.install("github")
    expect(JSON.parse(await readFile(join(profile, "extensions-installed.json"), "utf8")))
      .toEqual({ version: 1, installed: ["github", "sample"] })
    catalog = await createExtensionCatalog(config, profile, testCatalogProtocol)
    expect((await catalog.list()).map(item => [item.id, item.installed]))
      .toEqual([["github", true], ["sample", true]])
    expect((await catalog.requireInstalled("github")).capability).toBe("panel.right")
    expect(await catalog.requireInstalled("github")).toMatchObject({
      logicMode: "process", processEntry: "dist/plugin.cjs", processOrder: "parallel",
    })
    expect(await catalog.requireInstalled("sample")).toMatchObject({ logicMode: "embedded" })
    expect("processEntry" in await catalog.requireInstalled("sample")).toBe(false)
    expect("processOrder" in await catalog.requireInstalled("sample")).toBe(false)
    await catalog.uninstall("github")
    catalog = await createExtensionCatalog(config, profile, testCatalogProtocol)
    expect((await catalog.list()).map(item => [item.id, item.installed]))
      .toEqual([["github", false], ["sample", true]])
    await expect(catalog.requireInstalled("github")).rejects.toThrow()
    await expect(catalog.install("undeclared")).rejects.toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("shipped extension definitions declare their execution modes", async () => {
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, "extensions-shipped-"))
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir,
      "../../../configs/extension.toml"), directory, testCatalogProtocol)
    const entries = await catalog.list()
    expect(entries.map(item => [item.id, item.logicMode, item.processEntry, item.processOrder]))
      .toEqual([
        ["camera", "process", "dist/plugin.cjs", "serial"],
        ["browser", "process", "dist/index.js", "serial"],
        ["github", "process", "dist/plugin.cjs", "parallel"],
        ["open-file", "process", "dist/plugin.cjs", "serial"],
        ["codex-gateway", "process", "dist/index.mjs", "serial"],
        ["antigravity", "process", "dist/index.js", "serial"],
      ])
    expect(entries.find(item => item.id === "open-file")).toMatchObject({
      switchLifecycle: "dispose", installed: false, view: "right.panel", capability: "panel.open-file",
      script: "embedded.js", style: "embedded.css", icon: "asset:icon.svg",
      overview: { enabled: true, label: "Open File", labels: { vi: "Mở file", en: "Open File" },
        icon: "extension", summary: "text", action: "open-extension", target: "open-file" },
    })
    const openFileIcon = entries.find(item => item.id === "open-file")?.iconUrl
    expect(openFileIcon?.startsWith("data:image/svg+xml;base64,")).toBe(true)
    expect(Buffer.from(openFileIcon!.split(",")[1]!, "base64").toString()).toContain('viewBox="1 1 22 22"')
    const browser = entries.find(item => item.id === "browser")!
    expect(browser).toMatchObject({ switchLifecycle: "dispose", installed: false,
      view: "right.panel", capability: "panel.browser" })
    expect(browser.builtIn).toBeUndefined()
    expect(browser.searchFallback).toBe(true)
    await expect(catalog.requireInstalled("browser")).rejects.toThrow()
    await catalog.install("browser")
    expect((await catalog.list()).find(item => item.id === "browser")?.installed).toBe(true)
    expect(await catalog.requireInstalled("browser")).toMatchObject({ id: "browser" })
    expect(JSON.parse(await readFile(join(directory, "extensions-installed.json"), "utf8")))
      .toEqual({ version: 1, installed: ["browser"] })
    const restored = await createExtensionCatalog(resolve(import.meta.dir,
      "../../../configs/extension.toml"), directory, testCatalogProtocol)
    expect((await restored.list()).find(item => item.id === "browser")?.installed).toBe(true)
    await restored.uninstall("browser")
    expect((await restored.list()).find(item => item.id === "browser")?.installed).toBe(false)
    await expect(restored.requireInstalled("browser")).rejects.toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("SVG icon belongs to its extension package and needs no Host icon registry", async () => {
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, "extensions-icon-"))
  const config = join(directory, "configs", "extension.toml")
  const packageRoot = join(directory, "plugins", "sample")
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>'
  try {
    await mkdir(join(directory, "configs"), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, "icon.svg"), svg)
    const manifest = ["version = 1", "[[extension]]", 'id = "sample"', 'logic = "embedded"',
      'name = "Sample"', 'version = "1.0"', 'description = "Icon test"',
      'icon = "asset:icon.svg"', 'location = "Right Panel"',
      'capability = "panel.sample"', 'view = "right.panel"',
      'script = "embedded.js"', 'style = "embedded.css"'].join("\n")
    await writeFile(config, manifest)
    const catalog = await createExtensionCatalog(config, directory, testCatalogProtocol)
    const [entry] = await catalog.list()
    expect(entry.icon).toBe("asset:icon.svg")
    expect(entry.iconUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true)
    expect(Buffer.from(entry.iconUrl!.split(",")[1]!, "base64").toString()).toBe(svg)
    await writeFile(config, manifest.replace("asset:icon.svg", "asset:../outside.svg"))
    await expect(catalog.list()).rejects.toThrow("Invalid extension icon asset")
    await writeFile(config, manifest)
    await rm(join(packageRoot, "icon.svg"))
    await expect(catalog.list()).rejects.toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const extensionFields = [
  'id = "sample"',
  'name = "Sample"',
  'version = "1.0"',
  'description = "Sample extension"',
  'icon = "package"',
  'location = "Right Panel"',
  'capability = "panel.sample"',
  'view = "right.panel"',
  'script = "sample.js"',
  'style = "sample.css"',
]

const invalidModes: Array<{ description: string; fields: string[] }> = [
  { description: "undeclared logic", fields: [] },
  { description: "invalid logic", fields: ['logic = "external"'] },
  { description: "wrong logic type", fields: ["logic = true"] },
  { description: "missing process entry", fields: ['logic = "process"', 'process_order = "parallel"'] },
  { description: "empty process entry", fields: ['logic = "process"', 'process_entry = ""', 'process_order = "parallel"'] },
  { description: "wrong process entry type", fields: ['logic = "process"', 'process_entry = 123', 'process_order = "parallel"'] },
  { description: "missing process order", fields: ['logic = "process"', 'process_entry = "src/index.mjs"'] },
  { description: "invalid process order", fields: ['logic = "process"', 'process_entry = "src/index.mjs"', 'process_order = "async"'] },
  { description: "wrong process order type", fields: ['logic = "process"', 'process_entry = "src/index.mjs"', 'process_order = true'] },
  { description: "embedded with process entry", fields: ['logic = "embedded"', 'process_entry = "src/index.mjs"'] },
  { description: "embedded with process order", fields: ['logic = "embedded"', 'process_order = "parallel"'] },
  ...[
    "../outside.mjs", "src/../outside.mjs", "./src/index.mjs", "/tmp/backend.mjs",
    "C:/backend.mjs", "src\\index.mjs", "src//index.mjs", "src/.hidden.mjs",
    "src/index.mjs?query=1", "src/index.ts", "src/%2e%2e/evil.mjs",
    "src/backend.mjs/../../escape.mjs", "src/index.mjs#fragment",
    "NUL.mjs", "src/COM1.mjs", "src/folder./index.mjs",
  ].map(path => ({ description: `unsafe process entry ${path}`,
    fields: ['logic = "process"', `process_entry = ${JSON.stringify(path)}`, 'process_order = "parallel"'] })),
]

test("extension catalog rejects ambiguous modes, unsafe process entries and invalid process order", async () => {
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, "extensions-invalid-"))
  const config = join(directory, "extension.toml")
  try {
    const catalog = await createExtensionCatalog(config, directory, testCatalogProtocol)
    for (const scenario of invalidModes) {
      const document = ["version = 1", "[[extension]]", ...extensionFields, ...scenario.fields].join("\n")
      await writeFile(config, document)
      await expect(catalog.list()).rejects.toThrow()
      await expect(catalog.install("sample")).rejects.toThrow()
    }
    await writeFile(config, ["version = 1", "[[extension]]", ...extensionFields,
      'logic = "process"', 'process_entry = "src/workers/backend.mjs"', 'process_order = "serial"'].join("\n"))
    expect((await catalog.list())[0]).toMatchObject({ logicMode: "process",
      processEntry: "src/workers/backend.mjs", processOrder: "serial" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})
