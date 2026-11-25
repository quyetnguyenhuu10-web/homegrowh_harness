import { expect, test } from "bun:test"
import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import { createDesktopPanelLifecycle } from "../src/desktop_host.panel_lifecycle.support_public.js"
import type { createExtensionCatalog } from "../src/extension_catalog.owner.js"

function fixture() {
  const operations: { operation: string; extension: string; path?: string }[] = []
  const handle = { marker: "fake-plugin" } as unknown as PluginHandle
  const specs = ["alpha", "beta", "github"].map(id => ({
    id, name: id, version: "1", description: id, icon: "code", location: "right",
    capability: "panel.right", view: "right.panel", logicMode: "embedded" as const,
    script: "embedded.js", style: "embedded.css", installed: true,
  }))
  const catalog = Promise.resolve({
    requireInstalled: async (id: string) => {
      const found = specs.find(spec => spec.id === id)
      if (!found) throw Error("Unknown extension " + id)
      return found
    },
  }) as unknown as ReturnType<typeof createExtensionCatalog>
  const lifecycle = createDesktopPanelLifecycle({
    extensionCatalog: catalog,
    resolveExtension: async () => handle,
    invoke: async (_plugin, operation, input) => {
      const extension = String(input.instanceId ?? input.repositoryPath ?? "?")
      operations.push({ operation, extension,
        ...(typeof input.repositoryPath === "string" ? { path: input.repositoryPath } : {}) })
      if (operation === "describe") return { pluginId: currentExtension, entry: "embedded.html" }
      if (operation === "open") return { ready: true,
        url: "http://127.0.0.1:44333/embedded.html" }
      return { ok: true }
    },
    sendChat: async request => ({
      value: request.method === "bootstrap" ? { repositoryPaths: [...paths.values(), "D:\\draft-only"] }
        : { repositoryPath: request.method === "panel_context"
          ? paths.get(request.conversationId) ?? "D:\\repo-a" : "D:\\repo-a" },
      error: null,
    }),
    getChatUrl: () => "http://127.0.0.1:3000/index.html",
    canReuseExtensionPanel: (panel, spec, repositoryPath) =>
      panel?.extensionId === spec.id && (!repositoryPath || panel.repositoryPath === repositoryPath),
    protocol: { error: (_operation, message) => Error(message) },
    normalizeError: cause => cause,
  })
  let currentExtension = "alpha"
  const paths = new Map<string, string>([["chat-a", "D:\\repo-a"], ["chat-b", "D:\\repo-b"]])
  const mount = async (id: string, revision: number, conversation = "chat-a", draft?: string) => {
    currentExtension = id
    return lifecycle.openExtension(id, conversation, revision, draft)
  }
  return { lifecycle, operations, paths, mount }
}

test("Host panel owner retains two independent instances without recreating them on switches", async () => {
  const { lifecycle, operations, mount } = fixture()
  await lifecycle.clear(1)
  const alpha = await mount("alpha", 1)
  expect(alpha.reused).toBe(false)
  lifecycle.setLifecycle("alpha", "retain")
  await lifecycle.clear(2)
  const beta = await mount("beta", 2)
  expect(beta.reused).toBe(false)
  lifecycle.setLifecycle("beta", "retain")
  await lifecycle.clear(3)
  expect(lifecycle.getRetainedExtensionIds()).toEqual(["alpha", "beta"])
  expect(await lifecycle.activateRetained("alpha", 3)).toEqual({
    reused: true, assetUrl: alpha.assetUrl,
  })
  await lifecycle.clear(4)
  expect(await lifecycle.activateRetained("beta", 4)).toEqual({
    reused: true, assetUrl: beta.assetUrl,
  })
  expect(operations.filter(item => item.operation === "open")).toHaveLength(2)
  expect(operations.filter(item => item.operation === "close")).toHaveLength(0)
  await lifecycle.closeAll()
  expect(operations.filter(item => item.operation === "close")).toHaveLength(2)
  expect(lifecycle.getPanel()).toBeNull()
  expect(lifecycle.getRetainedExtensionIds()).toEqual([])
})

test("Host rejects obsolete revisions and prevents stale retained panels after navigation", async () => {
  const { lifecycle, mount, operations } = fixture()
  await lifecycle.clear(1)
  await mount("alpha", 1)
  lifecycle.setLifecycle("alpha", "retain")
  await lifecycle.clear(2)
  expect(await lifecycle.activateRetained("alpha", 1)).toBe(false)
  expect(lifecycle.getRetainedExtensionIds()).toEqual(["alpha"])
  await lifecycle.resetForNavigation()
  expect(lifecycle.getRetainedExtensionIds()).toEqual([])
  expect(operations.filter(item => item.operation === "close")).toHaveLength(1)
  expect(await lifecycle.activateRetained("alpha", 2)).toBe(false)
})

test("Retained Git panel lifecycle does not invoke plugin repository changes", async () => {
  const { lifecycle, mount, operations } = fixture()
  await lifecycle.clear(1)
  await mount("github", 1)
  lifecycle.setLifecycle("github", "retain")
  await lifecycle.clear(2)
  expect(lifecycle.getRetainedExtensionIds()).toContain("github")
  const reused = await lifecycle.activateRetained("github", 2)
  expect(reused).not.toBe(false)
  expect(operations.filter(item => item.operation === "open")).toHaveLength(1)
  expect(operations.filter(item => item.operation === "set_repository")).toHaveLength(0)
  await lifecycle.closeAll()
})

test("Dispose policy keeps the instance alive on tab switches and releases only on explicit close", async () => {
  const { lifecycle, mount, operations } = fixture()
  await lifecycle.clear(1)
  const alpha = await mount("alpha", 1)
  lifecycle.setLifecycle("alpha", "dispose")
  await lifecycle.clear(2)
  expect(lifecycle.getRetainedExtensionIds()).toContain("alpha")
  expect(operations.filter(item => item.operation === "close")).toHaveLength(0)
  await mount("beta", 2)
  lifecycle.setLifecycle("beta", "retain")
  await lifecycle.clear(3)
  expect(await lifecycle.activateRetained("alpha", 3)).toEqual({
    reused: true, assetUrl: alpha.assetUrl,
  })
  expect(operations.filter(item => item.operation === "open")).toHaveLength(2)
  expect(operations.filter(item => item.operation === "close")).toHaveLength(0)
  await lifecycle.close("alpha")
  expect(lifecycle.getPanel()).toBeNull()
  expect(operations.filter(item => item.operation === "close")).toHaveLength(1)
  expect(lifecycle.getRetainedExtensionIds()).toEqual(["beta"])
  await lifecycle.activateRetained("beta", 4)
  expect(operations.filter(item => item.operation === "close")).toHaveLength(1)
  await lifecycle.closeAll()
  expect(operations.filter(item => item.operation === "close")).toHaveLength(2)
})

test("Draft repository can open a panel without creating or selecting a fake conversation", async () => {
  const { lifecycle, mount, operations } = fixture()
  await lifecycle.clear(1)
  await expect(mount("github", 1, "", "D:\\unregistered")).rejects.toThrow("Draft repository is not registered")
  expect(operations).toHaveLength(0)
  const opened = await mount("github", 1, "", "D:\\draft-only")
  expect(opened.reused).toBe(false)
  expect(operations.find(item => item.operation === "open")?.path).toBe("D:\\draft-only")
  await lifecycle.closeAll()
})
