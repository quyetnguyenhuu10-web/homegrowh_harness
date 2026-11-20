import { expect, test } from "bun:test"
import { deserialize, serialize } from "node:v8"
import type { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"
import { createRemotePluginRegistry } from "../src/lib/plugin-hub-client.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { SERVICE_REQUEST_ADDRESS, SERVICE_READY_ADDRESS } from "../../../../../package/plugin/src/protocol.public.js"
import type { PluginServiceRequest, PluginServiceResult } from "../src/lib/plugin-hub-client.contract.js"
import type { ServiceRequest, ServiceResult } from "../../../../../package/plugin/src/protocol.contract.js"

// Both sides of the process boundary must accept precisely the same wire
// requests and results, even though they never import each other's runtime.
const assertWireCompatibility = (_client: PluginServiceRequest, _server: ServiceRequest,
  _clientResult: PluginServiceResult<unknown>, _serverResult: ServiceResult<unknown>) => {
  const a: ServiceRequest = _client
  const b: PluginServiceRequest = _server
  const c: ServiceResult<unknown> = _clientResult
  const d: PluginServiceResult<unknown> = _serverResult
  void [a, b, c, d]
}
void assertWireCompatibility

const pluginClientPorts = {
  isError: is_hh_error, normalizeError: normalize_error,
  requestAddress: SERVICE_REQUEST_ADDRESS, readyAddress: SERVICE_READY_ADDRESS,
}

type Packet = { kind: "data" | "receipt"; address: string; message_id: string; status: string; payload: Uint8Array }
type Request = {
  id: string; method: string; capability?: string; version?: string
  name?: string; input?: unknown
  instance_id?: string; generation?: number; reply_address: string
}

function createMockService() {
  const requests: Request[] = []
  const receivers = new Map<string, Array<(packet: Packet) => void>>()
  const queued = new Map<string, Packet[]>()
  const push = (address: string, packet: Packet) => {
    const waiter = receivers.get(address)?.shift()
    if (waiter) waiter(packet)
    else {
      const queue = queued.get(address) ?? []
      queue.push(packet)
      queued.set(address, queue)
    }
  }
  const hub = {
    async register(address: string) { return address },
    receive(handle: string): Promise<Packet> {
      const next = queued.get(handle)?.shift()
      if (next) return Promise.resolve(next)
      return new Promise(resolve => {
        const waiters = receivers.get(handle) ?? []
        waiters.push(resolve)
        receivers.set(handle, waiters)
      })
    },
    async send(address: string, payload: Uint8Array) {
      expect(address).toBe("plugin.service.requests")
      const request = deserialize(payload) as Request
      requests.push(request)
      const nested = {
        source: "plugin_loader", operation: "api_resolve", type: "protocol_error",
        message: "Missing API", data: [{ api: request.name }], causes: [],
      }
      const result = request.method === "resolve"
        ? request.capability === "unknown"
          ? { value: null, error: { source: "plugin_service", operation: "resolve", type: "not_found",
              message: "Missing capability", data: [], causes: [] } }
          : { value: { capability: request.capability, instance_id: "instance-1",
              generation: 1, apis: [{ id: 1, name: "list_models", input: true, output: true }] },
            error: null }
        : request.name === "invalid"
          ? { value: null, error: { source: "plugin_service", operation: "invoke", type: "dependency_error",
              message: "Plugin failed", data: [], causes: [nested] } }
          : { value: request.input, error: null }
      push(request.reply_address, {
        kind: "data", address: request.reply_address, message_id: request.id,
        status: "", payload: serialize({ id: request.id, result }),
      })
      return request.id
    },
  }
  return { hub: hub as unknown as HubChannel, requests }
}

test("Plugin Service client resolves capability, binds generation and invokes by instance identity", async () => {
  const mock = createMockService()
  const registry = await createRemotePluginRegistry(mock.hub, pluginClientPorts)
  try {
    const resolved = await registry.resolve("session.model")
    expect(resolved.error).toBeNull()
    if (resolved.error) throw resolved.error
    const model = resolved.value
    expect(model).toMatchObject({ capability: "session.model", instance_id: "instance-1", generation: 1 })
    const invoked = await model.invoke("list_models", { runtime_config_path: "runtime.toml" })
    expect(invoked).toEqual({ value: { runtime_config_path: "runtime.toml" }, error: null })
    expect(mock.requests.map(request => request.method)).toEqual(["resolve", "invoke"])
    expect(mock.requests[0]).toMatchObject({ capability: "session.model" })
    expect(mock.requests[0].version).toBeUndefined()
    expect(mock.requests.slice(1).map(request => [
      request.instance_id, request.generation, request.capability,
    ])).toEqual([["instance-1", 1, "session.model"]])
    expect(mock.requests.every(request => !("manifest" in request))).toBe(true)
    expect(mock.requests.every(request => !("args" in request))).toBe(true)
  } finally { registry.close() }
})

test("Plugin Service preserves nested errors and unknown-capability failures", async () => {
  const mock = createMockService()
  const registry = await createRemotePluginRegistry(mock.hub, pluginClientPorts)
  try {
    const missing = await registry.resolve("unknown")
    expect(missing.error).toMatchObject({ source: "plugin_service", operation: "resolve" })
    const model = await registry.resolve("session.model")
    if (model.error) throw model.error
    const failed = await model.value.invoke("invalid", {})
    expect(failed.error).toMatchObject({
      source: "plugin_service", causes: [{ source: "plugin_loader", operation: "api_resolve" }],
    })
    expect(Object.keys(failed.error ?? {}).sort()).toEqual([
      "causes", "data", "message", "operation", "source", "type",
    ])
  } finally { registry.close() }
})
