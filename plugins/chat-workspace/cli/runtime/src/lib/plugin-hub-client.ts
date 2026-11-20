import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { serialize, deserialize } from "node:v8"
import type { HHError } from "../error.contract.js"
import type { PluginHubTransport } from "./plugin-hub-transport.contract.js"
import { isJsonObject } from "./json-object.shared_leaf.js"
import type {
  PluginHubService, PluginServiceRequest, PluginServiceResult,
} from "./plugin-hub-client.contract.js";


/** Host-facing handle: no Loader manifest, implementation path or Loader type. */
export type RemotePluginResult<T> = PluginServiceResult<T>
export type RemotePluginHandle = {
  readonly capability: string
  readonly instance_id: string
  readonly generation: number
  invoke(name: string, input: Record<string, unknown>): Promise<RemotePluginResult<unknown>>
}

type Pending = {
  resolve(result: RemotePluginResult<unknown>): void
  reject(error: HHError): void
}

export type RemotePluginRegistry = {
  resolve(capability: string, version?: string): Promise<RemotePluginResult<RemotePluginHandle>>
  close(): void
}
export type { PluginHubService } from "./plugin-hub-client.contract.js";

/** The owner of the Plugin Service supplies its canonical error semantics and
 * wire addresses. This transport consumes neither owning Public API. */
export type PluginHubClientPorts = {
  isError(value: unknown): value is HHError
  normalizeError(cause: unknown, context: { source: string; operation: string }): HHError
  requestAddress: string
  readyAddress: string
}

let activeRegistry: RemotePluginRegistry | null = null
/** Host bootstrap configures this once after the Plugin service is ready. */
export function useRemotePluginRegistry(registry: RemotePluginRegistry): void {
  activeRegistry = registry
}
export function configuredRemotePluginRegistry(): RemotePluginRegistry {
  if (!activeRegistry) throw {
    source: "host_plugin_hub", operation: "registry", type: "configuration_error",
    message: "Remote Plugin Service has not been configured", data: [], causes: [],
  } satisfies HHError
  return activeRegistry
}

const validResult = (value: unknown, isError: PluginHubClientPorts["isError"]): value is RemotePluginResult<unknown> => {
  if (typeof value !== "object" || value === null) return false
  if (!("error" in value) || !("value" in value)) return false
  if (value.error === null) return true
  return value.value === null && isError(value.error)
}
const errorFrom = (cause: unknown, operation: string, ports: PluginHubClientPorts): HHError =>
  ports.normalizeError(cause, { source: "host_plugin_hub", operation })

/** Correlated Plugin Service RPC over Message Hub; no Loader import or manifest path. */
export async function createRemotePluginRegistry(
  hub: PluginHubTransport, ports: PluginHubClientPorts,
): Promise<RemotePluginRegistry> {
  const replyAddress = `host.plugin.reply.${randomUUID()}`
  const handle = await hub.register(replyAddress)
  const pending = new Map<string, Pending>()
  const messageIds = new Map<string, string>()
  const earlyFailures = new Map<string, string>()
  let closed = false
  let broken: HHError | null = null

  const failAll = (cause: unknown): void => {
    const error = errorFrom(cause, "receive", ports)
    broken = error
    for (const operation of pending.values()) operation.reject(error)
    pending.clear()
    messageIds.clear()
    earlyFailures.clear()
  }
  void (async () => {
    for (;;) {
      if (closed) return
      const packet = await hub.receive(handle)
      if (closed) return
      if (packet.kind === "receipt") {
        if (packet.status === "accepted") continue
        if (packet.status === "delivered") {
          messageIds.delete(packet.message_id)
          continue
        }
        const requestId = messageIds.get(packet.message_id)
        if (requestId) {
          const operation = pending.get(requestId)
          if (operation) {
            pending.delete(requestId)
            operation.reject({ source: "host_plugin_hub", operation: "delivery",
              type: "dependency_error", message: "Plugin Hub delivery was not confirmed",
              data: [{ message_id: packet.message_id, status: packet.status }], causes: [] })
          }
          messageIds.delete(packet.message_id)
        } else earlyFailures.set(packet.message_id, packet.status)
        continue
      }
      if (packet.address !== replyAddress) throw new Error("Plugin Hub response address mismatch")
      const decoded: unknown = deserialize(packet.payload)
      if (typeof decoded !== "object" || decoded === null || !("id" in decoded)
        || typeof decoded.id !== "string" || !("result" in decoded)
        || !validResult(decoded.result, (value): value is HHError => ports.isError(value))) throw new Error("Invalid Plugin Hub response envelope")
      const response = { id: decoded.id, result: decoded.result }
      const operation = pending.get(response.id)
      if (operation) {
        pending.delete(response.id)
        for (const [messageId, requestId] of messageIds) {
          if (requestId === response.id) messageIds.delete(messageId)
        }
        operation.resolve(response.result)
      }
    }
  })().catch(cause => { if (!closed) failAll(cause) })

  const rpc = (request: PluginServiceRequest): Promise<RemotePluginResult<unknown>> => {
    if (broken) return Promise.reject(broken)
    if (closed) return Promise.reject({
      source: "host_plugin_hub", operation: "request", type: "state_error",
      message: "Remote Plugin Registry has closed", data: [], causes: [],
    } satisfies HHError)
    return new Promise<RemotePluginResult<unknown>>((complete, reject) => {
      pending.set(request.id, { resolve: complete, reject })
      void hub.send(ports.requestAddress, serialize(request), replyAddress)
        .then(messageId => {
          if (!pending.has(request.id)) return undefined
          const early = earlyFailures.get(messageId)
          if (early) {
            earlyFailures.delete(messageId)
            const operation = pending.get(request.id)
            if (operation) {
              pending.delete(request.id)
              operation.reject({ source: "host_plugin_hub", operation: "delivery",
                type: "dependency_error", message: "Plugin Hub delivery was not confirmed",
                data: [{ message_id: messageId, status: early }], causes: [] })
            }
          } else messageIds.set(messageId, request.id)
          return undefined
        })
        .catch(cause => {
          const operation = pending.get(request.id)
          if (operation) {
            pending.delete(request.id)
            operation.reject(errorFrom(cause, "send", ports))
          }
        })
    })
  }

  const registry: RemotePluginRegistry = {
    async resolve(capability, version) {
      const loaded = await rpc({
        id: randomUUID(), method: "resolve", reply_address: replyAddress, capability,
        ...(version === undefined ? {} : { version }),
      })
      if (loaded.error !== null) return { value: null, error: loaded.error }
      const descriptor = loaded.value
      if (!isJsonObject(descriptor) || !Array.isArray(descriptor.apis)
        || descriptor.capability !== capability
        || typeof descriptor.instance_id !== "string" || !descriptor.instance_id
        || typeof descriptor.generation !== "number"
        || !Number.isSafeInteger(descriptor.generation) || descriptor.generation < 1)
        return { value: null, error: {
          source: "host_plugin_hub", operation: "resolve", type: "protocol_error",
          message: "Plugin Service returned an invalid capability descriptor",
          data: [{ capability }], causes: [],
        } }
      const instanceId = descriptor.instance_id
      const generation = descriptor.generation
      const plugin: RemotePluginHandle = {
        capability, instance_id: instanceId, generation,
        invoke: (name: string, input: Record<string, unknown>) => rpc({
          id: randomUUID(), reply_address: replyAddress,
          method: "invoke", capability, instance_id: instanceId,
          generation, name, input,
        }),
      }
      return { value: plugin, error: null }
    },
    close() {
      if (closed) return
      closed = true
      failAll({ source: "host_plugin_hub", operation: "close", type: "state_error",
        message: "Remote Plugin Registry has closed", data: [], causes: [] } satisfies HHError)
      if (activeRegistry === registry) activeRegistry = null
    },
  }
  return registry
}

/** Start the independent Plugin Service after Host owns Message Hub. */
export async function startPluginHubService(
  hub: PluginHubTransport, ports: PluginHubClientPorts,
): Promise<PluginHubService> {
  const readyAddress = ports.readyAddress
  const readyHandle = await hub.register(readyAddress)
  const entry = resolve(import.meta.dir, "../../../service/plugin_service.public.ts")
  const child = spawn(process.execPath, [entry], {
    cwd: resolve(import.meta.dir, "../../../../../.."),
    env: { ...process.env, HH_PLUGIN_HUB_ENDPOINT: hub.endpoint,
      HH_PLUGIN_HUB_EXECUTABLE: hub.executable,
      HH_PLUGIN_HUB_SERVICE_ADDRESS: ports.requestAddress },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  })
  let stderr = ""
  child.stderr?.on("data", data => { stderr = (stderr + String(data)).slice(-8192) })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
    child.once("error", fail)
    child.once("exit", (code, signal) => done({ code, signal }))
  })
  // A rejected process-start promise is observed even if Hub announces readiness first.
  void exited.catch(() => {})
  const bounded = <T>(operation: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(label + "; " + stderr)), ms)
    })]).finally(() => { if (timer) clearTimeout(timer) })
  }
  const terminate = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await bounded(exited.catch(() => ({ code: null, signal: null })), 4000,
      "Plugin Hub shutdown timed out")
  }
  try {
    const ready = await bounded(Promise.race([
      (async () => {
        for (;;) {
          const received = await hub.receive(readyHandle)
          if (received.kind !== "data") continue
          const packet: unknown = deserialize(received.payload)
          if (typeof packet !== "object" || packet === null || !("type" in packet)
            || packet.type !== "ready" || !("ok" in packet)) throw new Error("Invalid Plugin Hub ready")
          if (packet.ok !== true) throw ("error" in packet ? packet.error : new Error("Plugin Hub startup failed"))
          return true
        }
      })(),
      exited.then(status => { throw Error(`Plugin Hub exited before ready: ${JSON.stringify(status)}; ${stderr}`) }),
    ]), 15000, "Plugin Hub startup timed out")
    if (!ready) throw new Error("Plugin Hub was not ready")
  } catch (cause) {
    await terminate()
    throw errorFrom(cause, "service_start", ports)
  }
  return { close: terminate }
}
