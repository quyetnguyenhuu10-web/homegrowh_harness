import { ipcMain, shell } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import type { createExtensionCatalog } from "./extension_catalog.owner.js"
import { error, object, type Result } from "./desktop_protocol.public.js"

/** Authorized extension configuration IPC. No panel ownership or creation here. */
export function registerExtensionSetupHandlers(deps: {
  root: string
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  getPanel: () => { extensionId: string; handle: PluginHandle } | null
  sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  invoke: (plugin: PluginHandle, name: string, input: Record<string, unknown>) => Promise<unknown>
  resultError: (cause: unknown, operation: string) => Result
}) {
  const { root, extensionCatalog, getPanel, sender, invoke, resultError } = deps
  /** Only an installed, currently mounted extension may request diagnostics.
   * These are Host-mediated plugin operations; no direct Chat Workspace or
   * local credential API is exposed to the renderer. */
  ipcMain.handle("desktop:extension-setup", async (event, request: unknown): Promise<Result> => {
    try {
      sender(event)
      if (!object(request) || typeof request.extensionId !== "string"
        || !["chatgpt-web", "codex-gateway"].includes(request.extensionId)
        || getPanel()?.extensionId !== request.extensionId)
        throw error("extension_setup", "No active authorized model extension setup panel")
      const codex = request.extensionId === "codex-gateway"
      if (!((codex ? ["status", "ensure_key", "start", "login", "stop", "test"]
        : ["status", "test", "connect", "disconnect"]).includes(String(request.method))))
        throw error("extension_setup", "Unsupported extension setup method")
      if (!codex && request.method === "connect" &&
        (typeof request.tunnelId !== "string" || request.tunnelId.length > 96
          || request.apiKey !== undefined &&
            (typeof request.apiKey !== "string" || request.apiKey.length > 4096)))
        throw error("extension_setup", "Invalid connection form data")
      const spec = await (await extensionCatalog).requireInstalled(request.extensionId)
      if (spec.capability !== "models.register" || spec.view !== "right.panel")
        throw error("extension_setup", "Extension does not provide the setup capability")
      const current = getPanel()
      if (!current) throw error("extension_setup", "Setup panel is no longer mounted")
      const method = (codex ? {
        status: "setup_status", ensure_key: "setup_key", start: "setup_start",
        login: "setup_login", stop: "setup_stop", test: "setup_test",
      } : {
        status: "setup_status", test: "setup_test",
        connect: "setup_connect", disconnect: "setup_disconnect",
      })[request.method as "status" | "test" | "connect" | "disconnect" |
        "ensure_key" | "start" | "login" | "stop"]
      if (!method) throw error("extension_setup", "Unrecognized authorized setup API")
      const payload = request.method === "connect" ? {
        tunnelId: request.tunnelId, apiKey: request.apiKey ?? "",
      } : {}
      const result = await invoke(current.handle, method, payload)
      if (codex && request.method === "login") {
        if (!object(result) || typeof result.authorize_url !== "string")
          throw error("codex_login", "No valid Codex authorization URL")
        const url = new URL(result.authorize_url)
        if (url.protocol !== "https:" || url.hostname !== "auth.openai.com" ||
          url.pathname !== "/oauth/authorize" || url.username || url.password ||
          !url.searchParams.get("state") || !url.searchParams.get("code_challenge") ||
          url.searchParams.get("redirect_uri") !== "http://localhost:1455/auth/callback")
          throw error("codex_login", "Untrusted Codex OAuth authorization link")
        await shell.openExternal(result.authorize_url)
        if (getPanel() !== current) throw error("extension_setup", "Setup panel closed during login")
        return { value: { opened: true }, error: null }
      }
      if (getPanel() !== current) throw error("extension_setup", "Setup panel was closed before the result arrived")
      return { value: result, error: null }
    } catch (cause) { return resultError(cause, "extension_setup") }
  })
  ipcMain.handle("desktop:setup-open-link", async (event, url: unknown): Promise<Result> => {
    try {
      sender(event)
      if (getPanel()?.extensionId !== "chatgpt-web" || typeof url !== "string"
        || !["https://chatgpt.com/plugins",
          "https://platform.openai.com/settings/organization/tunnels",
          "https://platform.openai.com/settings/organization/api-keys"].includes(url))
        throw error("setup_open_link", "Unapproved setup link")
      await shell.openExternal(url)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "setup_open_link") }
  })
  ipcMain.handle("desktop:setup-open-extension-folder", async (event): Promise<Result> => {
    try {
      sender(event)
      if (getPanel()?.extensionId !== "chatgpt-web")
        throw error("setup_open_folder", "The ChatGPT Web setup panel is not active")
      // Open the currently installed distribution folder, never a user-
      // supplied arbitrary path. Keep local paths out of the public guide.
      const directory = resolve(root, "plugins/chatgpt-web/extension")
      if (!(await stat(directory)).isDirectory())
        throw error("setup_open_folder", "Chrome extension folder is missing")
      const failure = await shell.openPath(directory)
      if (failure) throw error("setup_open_folder", failure)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "setup_open_folder") }
  })
}
