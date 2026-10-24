import { test, expect } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createExtensionCatalog, type ExtensionSpec } from "../src/extension_catalog.owner.js"
import { createExtensionRuntimeOwner } from "../src/extension_runtime.owner.js"

const root = resolve(import.meta.dir, "../../..")
const describe = async (handle: Awaited<ReturnType<ReturnType<typeof createExtensionRuntimeOwner>["resolveExtension"]>>) => {
  const api = handle.apis.find(api => api.name === "describe")
  if (!api) throw Error("Plugin is missing describe")
  return api.invoke({})
}

test("Host reads TOML, reuses one backend, and owns shutdown of a process extension", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-extension-host-"))
  const owner = createExtensionRuntimeOwner(root)
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"), profile)
    const entries = await catalog.list()
    expect(entries.filter(item => item.logicMode === "process").length).toBe(3)
    for (const spec of entries) {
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
})

test("embedded mode loads UI logic in Host; process entry mismatch fails closed", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-extension-inline-"))
  const owner = createExtensionRuntimeOwner(root)
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"), profile)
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
  const owner2 = createExtensionRuntimeOwner(root)
  const mismatchProfile = await mkdtemp(join(tmpdir(), "hh-extension-mismatch-"))
  try {
    const catalog = await createExtensionCatalog(resolve(root, "configs/extension.toml"),
      mismatchProfile)
    const git = (await catalog.list()).find(entry => entry.id === "github")!
    if (git.logicMode !== "process") throw Error("Git fixture must use process mode")
    await expect(owner2.resolveExtension({ ...git, processEntry: "src/index.mjs" }))
      .rejects.toThrow("disagrees with manifest")
  } finally {
    await owner2.shutdown()
    await rm(mismatchProfile, { recursive: true, force: true })
  }
})
