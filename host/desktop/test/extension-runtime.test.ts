import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createExtensionCatalog, type ExtensionSpec } from "../src/extension_catalog.owner.js"
import { createExtensionRuntimeOwner } from "../src/extension_runtime.owner.js"
import { PluginRegistry } from "@hh/plugin"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createProcessBuffer } from "../../../package/plugin/runtime/process_buffer.mjs"
import { error } from "@hh/desktop-protocol"

const services = { Registry: PluginRegistry,
  errorPort: { normalize_error, is_hh_error },
  // Bun runs this test process but the actual managed extension protocol is
  // Node IPC with advanced serialization. Use the shipped trusted Node, not
  // Bun's distinct module resolver, for the non-Electron process entries.
  nodeExecutable: resolve(import.meta.dir, "../../../executable/node/node.exe"),
  createProcessBuffer, error }

const root = resolve(import.meta.dir, "../../..")
const describe = async (handle: Awaited<ReturnType<ReturnType<typeof createExtensionRuntimeOwner>["resolveExtension"]>>) => {
  const api = handle.apis.find(candidate => candidate.name === "describe")
  if (!api) throw Error("Plugin is missing describe")
  return api.invoke({})
}

test("Host reads TOML, reuses one backend, and owns shutdown of a process extension", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-extension-host-"))
  const owner = createExtensionRuntimeOwner(root, services)
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"), profile, testCatalogProtocol)
    const entries = await catalog.list()
    expect(entries.filter(item => item.logicMode === "process").map(item => item.id).sort())
      .toEqual(["antigravity", "browser", "camera", "codex-gateway", "github", "open-file"])
    const browser = entries.find(entry => entry.id === "browser")!
    expect(browser).toMatchObject({ logicMode: "process", processEntry: "dist/index.js" })
    const browserManifest = JSON.parse(await (await import("node:fs/promises"))
      .readFile(resolve(root, "plugins/browser/plugin.json"), "utf8"))
    expect(browserManifest.execution.runtimes).toEqual(["electron"])
    // Bun's IPC implementation does not support a separate Electron child.
    // Real Electron process integration is checked by Node/Electron tests.
    for (const spec of entries.filter(entry => entry.id !== "browser")) {
      const [first, second] = await Promise.all([
        owner.resolveExtension(spec), owner.resolveExtension(spec),
      ])
      expect(first).toBe(second)
      const result = await describe(first)
      expect(result.error).toBeNull()
      expect((result.value as { pluginId: string }).pluginId).toBe(spec.id)
    }
    await owner.shutdown()
    const git = entries.find(item => item.id === "github")!
    const newHandle = await owner.resolveExtension(git)
    expect(newHandle).not.toBeNull() // Host may explicitly reload after release.
    expect((await describe(newHandle)).error).toBeNull()
    const staged = await owner.stageExtension(git)
    expect(staged).not.toBe(newHandle)
    expect((await describe(staged)).error).toBeNull()
    // A replacement is never made live merely because its validation succeeds.
    expect(await owner.resolveExtension(git)).toBe(newHandle)
    await owner.promoteStaged(git.id)
    expect(await owner.resolveExtension(git)).toBe(staged)
  } finally {
    await owner.shutdown()
    await rm(profile, { recursive: true, force: true })
  }
}, 15_000)

test("embedded mode loads UI logic in Host; process entry mismatch fails closed", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-extension-inline-"))
  const owner = createExtensionRuntimeOwner(root, services)
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"), profile, testCatalogProtocol)
    const git = (await catalog.list()).find(entry => entry.id === "github")!
    const embedded: ExtensionSpec = { id: git.id, directory: git.directory, name: git.name,
      version: git.version, description: git.description, icon: git.icon, location: git.location,
      capability: git.capability, view: git.view, script: git.script, style: git.style,
      logicMode: "embedded" }
    const handle = await owner.resolveExtension(embedded)
    const result = await describe(handle)
    expect(result.error).toBeNull()
    expect((result.value as { pluginId: string }).pluginId).toBe("github")
    // Embedded modules remain in-process but each reload gets a unique entry
    // URL, so Node cannot keep executing an old cached compilation.
    const oldEntry = handle.manifest.execution.entry
    expect(oldEntry).toContain(".hh-agent-")
    const rejected = await owner.stageExtension(embedded)
    expect(rejected).not.toBe(handle)
    expect(await owner.resolveExtension(embedded)).toBe(handle)
    await owner.discardStaged(embedded.id)
    expect(await owner.resolveExtension(embedded)).toBe(handle)
    await owner.releaseExtension("github")
    const fresh = await owner.resolveExtension(embedded)
    expect(fresh.manifest.execution.entry).not.toBe(oldEntry)
    expect((await describe(fresh)).error).toBeNull()
    await expect(stat(resolve(root, "plugins/github", oldEntry))).rejects.toThrow()
  } finally {
    await owner.shutdown()
    await rm(profile, { recursive: true, force: true })
  }
  const owner2 = createExtensionRuntimeOwner(root, services)
  const mismatchProfile = await mkdtemp(join(tmpdir(), "hh-extension-mismatch-"))
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"),
      mismatchProfile, testCatalogProtocol)
    const git = (await catalog.list()).find(entry => entry.id === "github")!
    if (git.logicMode !== "process") throw Error("Git fixture must use process mode")
    await expect(owner2.resolveExtension({ ...git, processEntry: "src/index.mjs" }))
      .rejects.toThrow("disagrees with manifest")
  } finally {
    await owner2.shutdown()
    await rm(mismatchProfile, { recursive: true, force: true })
  }
})
