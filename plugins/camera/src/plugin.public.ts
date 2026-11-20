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

export const plugin = {
  async invoke(request: { api: number; input?: unknown }): Promise<unknown> {
    if (request.api === 1) return errors.splice(0)
    const input = record(request.input) ? request.input : {}
    try {
      if (request.api === 2) return { pluginId: "camera", entry: "panel.html" }
      if (request.api === 3) {
        const id = text(input.instanceId)
        const origin = text(input.rendererOrigin)
        if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)) throw TypeError("Invalid renderer origin")
        if (openInstances.has(id)) throw Error("Panel instance already open")
        const server = await getServer()
        const result = server.open(id, origin)
        openInstances.add(id)
        return result
      }
      if (request.api === 4) {
        const id = text(input.instanceId)
        openInstances.delete(id)
        if (serverTask) (await serverTask).closePage(id)
        return { closed: true }
      }
      if (request.api === 5) {
        openInstances.clear()
        const previous = serverTask
        serverTask = null
        if (previous) await (await previous).close()
        return { uninstalled: true }
      }
      throw Error("Unsupported Camera API")
    } catch (cause) {
      const error = normalize_error(cause, { source: "camera", operation: "api_" + request.api })
      errors.push(error)
      if (errors.length > 32) errors.shift()
      throw error
    }
  },
}
