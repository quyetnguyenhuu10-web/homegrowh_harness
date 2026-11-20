import { randomUUID } from "node:crypto"
import type { DesktopRequest } from "@hh/desktop-protocol/types"

/** The Web Host has NO extension manager. It owns exactly two published vendor
 * providers, started from their existing Node entrypoints, and uses the
 * original Chat Workspace model-registration contract within the server. */
type VendorId = "codex-gateway" | "antigravity"
type Invocation = { api: number; input: Record<string, unknown> }
export type VendorPlugin = { invoke(request: Invocation): Promise<unknown> }
export type VendorLoader = (id: VendorId) => Promise<VendorPlugin>
type Panel = { instanceId: string; url: URL; rendererOrigin: string }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export async function createWebVendorOwner(
  root: string,
  registrationGrant: string,
  request: (input: DesktopRequest) => Promise<unknown>,
  onError: (cause: unknown) => void,
  loadProvider: VendorLoader,
) {
  const plugins = new Map<VendorId, VendorPlugin>()
  const panels = new Map<VendorId, Panel>()
  const pending = new Map<VendorId, Promise<Panel>>()
  for (const id of ["codex-gateway", "antigravity"] as const) {
    try {
      // The Web Host composition root supplies precisely the two built-in
      // providers. Backend policy never imports another package's build output.
      const plugin = await loadProvider(id)
      const published = await plugin.invoke({ api: 13, input: {} })
      if (!record(published) || published.error !== null ||
        !Array.isArray(published.value) || !published.value.length)
        throw Error(`${id} did not publish a usable model catalog`)
      await request({ method: "models_register", extensionId: id, prefixes:
        [id === "codex-gateway" ? "codex/" : "antigravity/"],
        models: published.value, hostAuthorization: registrationGrant } as DesktopRequest)
      plugins.set(id, plugin)
      // Model registration is independent of OAuth availability: existing
      // conversations remain selectable even without connected credentials.
      const start = await plugin.invoke({ api: 19, input: {} })
      if (record(start) && start.error != null) onError(start.error)
    } catch (cause) {
      onError({ source: "web_vendor", operation: "initialize", type: "dependency_error",
        message: `Could not initialize ${id}`, data: [{ vendor: id }], causes: [],
        detail: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  return {
    async openPanel(extensionId: VendorId, rendererOrigin: string) {
      const plugin = plugins.get(extensionId)
      if (!plugin) throw Error(`Vendor ${extensionId} is unavailable`)
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin))
        throw Error("Panel renderer origin must be the trusted local Web Host")
      const current = panels.get(extensionId)
      if (current) return { ready: true }
      let task = pending.get(extensionId)
      if (!task) {
        task = (async (): Promise<Panel> => {
          const instanceId = randomUUID()
          const response = await plugin.invoke({ api: 15, input: { instanceId, rendererOrigin } })
          if (!record(response) || response.ready !== true || typeof response.url !== "string")
            throw Error("Vendor did not return an active panel")
          const url = new URL(response.url)
          if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
            url.username || url.password || !/^\/[0-9a-f]{48}\/panel\.html$/.test(url.pathname))
            throw Error("Vendor returned an invalid panel endpoint")
          const panel = { instanceId, url, rendererOrigin }
          panels.set(extensionId, panel)
          return panel
        })().finally(() => pending.delete(extensionId))
        pending.set(extensionId, task)
      }
      await task
      return { ready: true }
    },
    async proxyPanel(extensionId: VendorId, resource: string, method: string,
      query: string, contentType: string | undefined, body: Buffer) {
      const panel = panels.get(extensionId)
      if (!panel) throw Error("Vendor panel is not open")
      const allowed = extensionId === "codex-gateway"
        ? ["panel.html", "embedded.js", "embedded.css", "accounts", "usage", "resets",
          "consume_reset", "select", "disconnect", "remove", "rename", "action"]
        : ["panel.html", "embedded.js", "embedded.css", "state", "quota", "action"]
      if (!allowed.includes(resource) || (method !== "GET" && method !== "POST") ||
        (method === "POST" && body.byteLength > 4096))
        throw Error("Unsupported vendor panel resource")
      const target = new URL(resource + query, panel.url)
      if (target.origin !== panel.url.origin || !target.pathname.startsWith(
        panel.url.pathname.slice(0, -"panel.html".length)))
        throw Error("Unsafe vendor panel resource")
      const response = await fetch(target, { method,
        headers: { Origin: panel.rendererOrigin,
          ...(contentType ? { "Content-Type": contentType } : {}) },
        ...(method === "POST" ? { body: body.toString("utf8") } : {}), redirect: "error",
        signal: AbortSignal.timeout(30000) })
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.byteLength > 8 * 1024 * 1024) throw Error("Vendor panel response too large")
      return { status: response.status,
        mime: response.headers.get("Content-Type") ?? "application/octet-stream", bytes }
    },
    async vendorConversation(extensionId: VendorId,
      action: "create" | "list" | "query" | "repositories" | "authorize" | "title",
      repositoryPath?: string, conversationId?: string) {
      const value = await request({ method: "vendor_conversation", extensionId, action,
        ...(repositoryPath ? { repositoryPath } : {}),
        ...(conversationId ? { conversationId } : {}),
        hostAuthorization: registrationGrant } as DesktopRequest)
      return value
    },
    async create(repositoryPath: string, extensionId: VendorId) {
      const result = await request({ method: "vendor_conversation", action: "create",
        extensionId, repositoryPath, hostAuthorization: registrationGrant } as DesktopRequest)
      if (!record(result) || typeof result.conversationId !== "string")
        throw Error("Vendor conversation did not return an identity")
      const catalog = await request({ method: "bootstrap" } as DesktopRequest)
      if (!record(catalog) || !Array.isArray(catalog.conversations))
        throw Error("Vendor conversation catalog is unavailable")
      const created = catalog.conversations.find(item => record(item) && item.id === result.conversationId)
      if (!record(created)) throw Error("Vendor conversation was not committed to the catalog")
      return created
    },
    async action(extensionId: VendorId, operation: "status" | "start" | "login") {
      const plugin = plugins.get(extensionId)
      if (!plugin) throw Error(`Vendor ${extensionId} is unavailable`)
      const api = operation === "status" ? 17 : operation === "start" ? 19 : 20
      const response = await plugin.invoke({ api, input: {} })
      if (record(response) && response.error != null) throw response.error
      return response
    },
    async close() {
      for (const [id, panel] of panels) {
        try { await plugins.get(id)?.invoke({ api: 16, input: { instanceId: panel.instanceId } }) }
        catch (cause) { onError({ vendor: id, cause }) }
      }
      panels.clear()
      for (const [id, plugin] of plugins) {
        // Codex publishes setup_stop as API 21, while Antigravity does not.
        // Antigravity's existing lifecycle stop is API 4. Calling API 21 on
        // Antigravity used to produce a second "Unknown plugin API" failure
        // while unwinding an unrelated startup error such as EADDRINUSE.
        try { await plugin.invoke({ api: id === "codex-gateway" ? 21 : 4, input: {} }) }
        catch (cause) { onError({ vendor: id, cause }) }
      }
      plugins.clear()
    },
  }
}
