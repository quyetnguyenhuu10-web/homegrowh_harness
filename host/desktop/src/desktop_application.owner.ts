import { clipboard, ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type IpcMainEvent } from "electron"
import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { error, object, isRequest, type Result } from "@hh/desktop-protocol"
import { createHostEventFragmentDecoder } from "@hh/desktop-protocol/renderer-stream"
import { normalize_error } from "@hh/error-contract"
import { createNativeDocumentOwner } from "./native_document.owner.js"
import type { HomePresentation } from "../../renderer/applications/application.contract.js"

export const applicationTabs = ["home", "mcp", "personalization"] as const
export type ApplicationTab = typeof applicationTabs[number]
type NativeRect = { x: number; y: number; width: number; height: number }
export function createDesktopApplicationOwner(window: BrowserWindow, input: {
  directory: string; preload: string; backendUrl(): string; request(request: unknown): Promise<Result>
  report(cause: unknown): void; ready(tab: ApplicationTab, ready: boolean): void
  newChat(): Promise<Result>
  locale(value: "vi" | "en"): void
}) {
  const urls = Object.fromEntries(applicationTabs.map(tab => [tab, pathToFileURL(resolve(input.directory, tab + ".html")).href])) as Record<ApplicationTab, string>
  const owners = Object.fromEntries(applicationTabs.map(tab => [tab, createNativeDocumentOwner(window, {
    url: urls[tab], partition: "hh-desktop-application-" + tab + "-" + randomUUID(), preload: input.preload,
    failed: cause => { input.ready(tab, false); input.report(cause) }
  })])) as Record<ApplicationTab, ReturnType<typeof createNativeDocumentOwner>>
  const send = (tab: ApplicationTab, event: unknown) => {
    const guest = owners[tab].guest
    if (!guest.isDestroyed() && guest.getURL() === urls[tab]) guest.send("desktop:application-event", event)
  }
  const authorized = (event: IpcMainInvokeEvent | IpcMainEvent): ApplicationTab => {
    for (const tab of applicationTabs) {
      const guest = owners[tab].guest
      if (event.sender === guest && event.senderFrame === guest.mainFrame && event.senderFrame.url === urls[tab]) return tab
    }
    throw error("desktop_application", "Unknown application renderer")
  }
  const failure = (cause: unknown, operation: string): Result => ({ value: null, error: normalize_error(cause, { source: "desktop_application", operation }) })
  let homeState: HomePresentation = { title: "", navigationOpen: true, locale: "vi" }
  const publishHome = () => { const guest = owners.home.guest; if (!guest.isDestroyed() && guest.getURL() === urls.home) guest.send("desktop:application-home-state", homeState) }
  ipcMain.on("desktop:application-home-state-request", event => { try { if (authorized(event) === "home") publishHome() } catch (cause) { input.report(cause) } })
  ipcMain.handle("desktop:application-home-new-chat", async event => {
    try { if (authorized(event) !== "home") throw error("application_home", "Forbidden Home action"); return await input.newChat() }
    catch (cause) { return failure(cause, "home_new_chat") }
  })
  ipcMain.handle("desktop:application-request", async (event, request: unknown) => {
    try {
      const tab = authorized(event)
      const methods = tab === "mcp" ? ["mcp_list", "mcp_create", "mcp_connect", "get_ui_preferences"]
        : tab === "personalization" ? ["get_ui_preferences", "set_ui_preferences"] : []
      if (!isRequest(request) || !methods.includes(request.method)) throw error("desktop_application", "Forbidden application command")
      return await input.request(request)
    } catch (cause) { return failure(cause, "request") }
  })
  ipcMain.handle("desktop:application-font", async (event, request: unknown) => {
    try {
      if (authorized(event) !== "personalization" || !object(request)) throw error("application_font", "Forbidden font request")
      const base = new URL(input.backendUrl())
      if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port || base.username || base.password) throw error("application_font", "Invalid backend origin")
      let endpoint = "fonts", method = "GET", body: Uint8Array<ArrayBuffer> | undefined
      if (request.action === "read" || request.action === "remove") {
        if (typeof request.id !== "string" || !/^[a-f0-9]{64}$/.test(request.id)) throw error("application_font", "Invalid font ID")
        endpoint = "font/" + request.id; method = request.action === "remove" ? "DELETE" : "GET"
      } else if (request.action === "upload") {
        if (typeof request.name !== "string" || !/\.(ttf|otf|woff2?)$/i.test(request.name) || request.name.length > 255
          || !(request.bytes instanceof ArrayBuffer) || request.bytes.byteLength === 0 || request.bytes.byteLength > 8 * 1024 * 1024)
          throw error("application_font", "Invalid font upload")
        endpoint = "font-upload?name=" + encodeURIComponent(request.name); method = "POST"; body = new Uint8Array(request.bytes)
      } else if (request.action !== "list") throw error("application_font", "Unknown font operation")
      const response = await fetch(new URL("/chat/" + endpoint, base), { method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30000),
        headers: { Origin: base.origin, ...(body ? { "Content-Type": "application/octet-stream" } : {}) }, ...(body ? { body } : {}) })
      if (request.action === "read" && response.ok && !response.headers.get("content-type")?.includes("json")) {
        const bytes = await response.arrayBuffer()
        if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) throw error("application_font", "Invalid font response size")
        return { value: bytes, error: null }
      }
      const result: unknown = await response.json()
      if (!object(result) || !("value" in result) || !("error" in result) || (!response.ok && result.error === null)) throw error("application_font", "Invalid font receipt")
      return result
    } catch (cause) { return failure(cause, "font") }
  })
  ipcMain.handle("desktop:application-copy", (event, text: unknown) => {
    try {
      if (authorized(event) === "home" || typeof text !== "string" || text.length > 16 * 1024 * 1024) throw error("application_copy", "Invalid clipboard request")
      clipboard.writeText(text); return { value: true, error: null }
    } catch (cause) { return failure(cause, "copy") }
  })
  ipcMain.on("desktop:application-ready", (event, ready: unknown) => {
    try { if (typeof ready === "boolean") input.ready(authorized(event), ready) } catch (cause) { input.report(cause) }
  })
  let stream: AbortController | undefined, closed = false, current: ApplicationTab | undefined
  const connectEvents = () => {
    if (stream || closed) return
    const abort = new AbortController(); stream = abort
    void (async () => {
      const response = await fetch(new URL("/chat/events", input.backendUrl()), { headers: { Accept: "text/event-stream" }, signal: abort.signal, redirect: "error" })
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw error("application_events", "Backend event stream unavailable")
      const decoder = new TextDecoder(), fragments = createHostEventFragmentDecoder()
      let buffer = ""
      let localeRevision = 0
      void input.request({ method: "get_ui_preferences" }).then(result => {
        if (result.error) throw result.error
        if (localeRevision === 0 && object(result.value) && (result.value.locale === "vi" || result.value.locale === "en")) input.locale(result.value.locale)
      }).catch(input.report)
      send("mcp", { type: "resync" }); send("personalization", { type: "resync" })
      const reader = response.body.getReader()
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) throw error("application_events", "Backend event stream closed")
          buffer += decoder.decode(chunk.value, { stream: true })
          if (buffer.length > 1024 * 1024) throw error("application_events", "Invalid event frame size")
          for (;;) {
            const end = buffer.indexOf("\n\n")
            if (end < 0) break
            const data = buffer.slice(0, end).split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
            buffer = buffer.slice(end + 2)
            if (!data) continue
            const event = fragments.push(JSON.parse(data))
            if (!object(event)) continue
            if (event.type === "mcp_catalog") send("mcp", event)
            if (event.type === "ui_preferences_changed") {
              if (object(event.preferences) && (event.preferences.locale === "vi" || event.preferences.locale === "en")) {
                localeRevision++; input.locale(event.preferences.locale)
              }
              send("mcp", event); send("personalization", event)
            }
          }
        }
      } finally { void reader.cancel().catch(() => undefined); reader.releaseLock() }
    })().catch(cause => { if (!abort.signal.aborted) input.report(cause) }).finally(() => { if (stream === abort) stream = undefined })
  }
  return { urls, owners, send, start: connectEvents,
    homeState(state: HomePresentation) { homeState = state; publishHome() },
    geometry(rects: Record<ApplicationTab, NativeRect>, active: ApplicationTab) {
      for (const tab of applicationTabs) owners[tab].geometry(rects[tab])
      if (active !== current) {
        if (current && current !== "home") send(current, { type: "deactivate" })
        current = active
        if (active !== "home") {
          window.contentView.addChildView(owners[active].view)
          connectEvents(); send(active, { type: "activate" })
        }
      }
    },
    close() {
      closed = true; stream?.abort()
      for (const tab of applicationTabs) owners[tab].close()
      for (const channel of ["desktop:application-request","desktop:application-font","desktop:application-copy","desktop:application-home-new-chat"]) ipcMain.removeHandler(channel)
    }
  }
}
