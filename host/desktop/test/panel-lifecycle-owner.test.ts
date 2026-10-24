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
      value: { repositoryPath: request.method === "panel_context"
        ? paths.get(request.conversationId) ?? "D:\\repo-a" : "D:\\repo-a" },
      error: null,
    }),
    getChatUrl: () => "http://127.0.0.1:3000/index.html",
    canReuseExtensionPanel: (panel, spec, repositoryPath) =>
      panel?.extensionId === spec.id && (!repositoryPath || panel.repositoryPath === repositoryPath),
  })
  let currentExtension = "alpha"
  const paths = new Map<string, string>([["chat-a", "D:\\repo-a"], ["chat-b", "D:\\repo-b"]])
  const mount = async (id: string, revision: number, conversation = "chat-a") => {
    currentExtension = id
    return lifecycle.openExtension(id, conversation, revision)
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

test("Active repository updates route to the retained Git owner and remain serialized", async () => {
  const { lifecycle, mount, operations, paths } = fixture()
  await lifecycle.clear(1)
  await mount("github", 1)
  lifecycle.setLifecycle("github", "retain")
  await lifecycle.clear(2)
  const selected = await lifecycle.selectActiveRepository({
    conversationId: "chat-b", repositoryPath: paths.get("chat-b"),
  })
  expect(selected.error).toBeNull()
  expect(selected.value).toEqual({ changed: true, repositoryPath: "D:\\repo-b" })
  expect(lifecycle.getActiveRepositoryPath()).toBe("D:\\repo-b")
  expect(operations.filter(item => item.operation === "set_repository")).toHaveLength(1)
  const again = await lifecycle.selectActiveRepository({
    conversationId: "chat-b", repositoryPath: paths.get("chat-b"),
  })
  expect(again.value).toEqual({ changed: false, repositoryPath: "D:\\repo-b" })
  await lifecycle.closeAll()
})
