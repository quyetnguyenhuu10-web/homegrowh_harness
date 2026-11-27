import { normalize_error, type HHError } from "@hh/error-contract"
import { startCameraServer, type CameraServer } from "./server.js"

const errors: HHError[] = []
const openInstances = new Set<string>()
let serverTask: Promise<CameraServer> | null = null

function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw TypeError("Expected a nonempty string")
  return value
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function getServer(): Promise<CameraServer> {
  if (!serverTask) {
    serverTask = startCameraServer(__dirname, normalize_error).catch(cause => {
      serverTask = null
      throw cause
    })
  }
  return serverTask
}

export const application = {
  async request(operation: string, inputValue?: unknown): Promise<unknown> {
    const request = { input: inputValue }
    if (operation === "get_error") return errors.splice(0)
    const input = record(request.input) ? request.input : {}
    try {
      if (operation === "describe") return { pluginId: "camera", entry: "panel.html" }
      if (operation === "open") {
        const id = text(input.instanceId)
        const origin = text(input.rendererOrigin)
        if (origin !== "self" && !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)) throw TypeError("Invalid renderer origin")
        if (openInstances.has(id)) throw Error("Panel instance already open")
        const server = await getServer()
        const result = server.open(id, origin)
        openInstances.add(id)
        return result
      }
      if (operation === "close") {
        const id = text(input.instanceId)
        openInstances.delete(id)
        if (serverTask) (await serverTask).closePage(id)
        return { closed: true }
      }
      if (operation === "uninstall") {
        openInstances.clear()
        const previous = serverTask
        serverTask = null
        if (previous) await (await previous).close()
        return { uninstalled: true }
      }
      throw Error("Unsupported Camera API")
    } catch (cause) {
      const error = normalize_error(cause, { source: "camera", operation: operation })
      errors.push(error)
      if (errors.length > 32) errors.shift()
      throw error
    }
  },
}


// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: unknown) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function stopApplication() { return application.request("uninstall", {}); }
