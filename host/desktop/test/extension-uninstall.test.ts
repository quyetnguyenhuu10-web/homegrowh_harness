import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"
import { uninstallExtensionTransaction } from "../src/extension_uninstall.owner.js"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

test("uninstall invokes the registered API before catalog commit and propagates its message", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-extension-uninstall-"))
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir,
      "../../../configs/extension.toml"), profile, testCatalogProtocol)
    await catalog.install("browser")
    const steps: string[] = []
    const receipt = await uninstallExtensionTransaction("browser", {
      closePanel: async () => { steps.push("close") },
      invokePlugin: async () => {
        steps.push("api")
        expect((await catalog.list()).find(entry => entry.id === "browser")?.installed).toBe(true)
        return { uninstalled: true, message: "Plugin confirms cleanup" }
      },
      releaseCapabilities: async () => { steps.push("capabilities") },
      commitUninstall: async () => { steps.push("catalog"); await catalog.uninstall("browser") },
      releaseRuntime: async () => { steps.push("release") },
    })
    expect(steps).toEqual(["close", "api", "capabilities", "release", "catalog"])
    expect(receipt).toEqual({ uninstalled: true, message: "Plugin confirms cleanup" })
    expect((await catalog.list()).find(item => item.id === "browser")?.installed).toBe(false)
  } finally { await rm(profile, { recursive: true, force: true }) }
})

test("uninstall rejects plugin errors, missing acknowledgement and Host failures without committing state", async () => {
  for (const outcome of [
    { value: null, error: { source: "browser", operation: "uninstall",
      type: "dependency_error", message: "Guest is locked", data: [], causes: [] } },
    undefined,
    { uninstalled: false },
    { uninstalled: true, message: 123 },
  ]) {
    const calls: string[] = []
    const failure = outcome && typeof outcome === "object" && "error" in outcome ? outcome.error : null
    await expect(uninstallExtensionTransaction("browser", {
      closePanel: async () => { calls.push("close") },
      invokePlugin: async () => {
        calls.push("api")
        if (failure) throw failure
        return outcome
      },
      releaseCapabilities: async () => { calls.push("capabilities") },
      commitUninstall: async () => { calls.push("catalog") },
      releaseRuntime: async () => { calls.push("release") },
    })).rejects.toBeTruthy()
    expect(calls).toEqual(["close", "api"])
  }
  const calls: string[] = []
  await expect(uninstallExtensionTransaction("any-extension", {
    closePanel: async () => { calls.push("close") },
    invokePlugin: async () => { calls.push("api"); return { uninstalled: true } },
    releaseCapabilities: async () => { throw Error("Registration failed") },
    commitUninstall: async () => { calls.push("catalog") },
    releaseRuntime: async () => { calls.push("release") },
  })).rejects.toThrow("Registration failed")
  expect(calls).toEqual(["close", "api"])
})

test("every current plugin manifest registers the same empty-input uninstall contract", async () => {
  const { readFile } = await import("node:fs/promises")
  for (const id of ["agent-demo-spark", "browser", "chat-workspace",
    "codex_gateway", "github"]) {
    const manifest = JSON.parse(await readFile(resolve(import.meta.dir, "../../../plugins",
      id, "plugin.json"), "utf8")) as {
        apis: Array<{ id: number; name: string; input: { required: string[] }; output: { required: string[] } }>
        capabilities: { provides: Array<{ apis: string[] }> }
      }
    const hook = manifest.apis.find(item => item.name === "uninstall")
    expect(hook?.input.required).toEqual([])
    expect(hook?.output.required).toEqual(["uninstalled"])
    expect(manifest.capabilities.provides.some(item => item.apis.includes("uninstall"))).toBe(true)
  }
})
