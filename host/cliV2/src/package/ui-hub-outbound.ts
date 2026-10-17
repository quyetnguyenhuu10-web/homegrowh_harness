import { serialize, deserialize } from "node:v8"
import { hostError } from "../error.js"
import type { HubChannel } from "./hub-channel.js"

type Publisher<T> = { subscribe(listener: (value: T) => void): () => void }

/** Host publishes view data; TUI independently registers and owns UI buffers. */
export function createUiHubOutbound(hub: HubChannel, conversationId: string,
  onError: (cause: unknown) => void,
  codec?: { encode(value: unknown): Uint8Array; decode(value: Uint8Array): unknown }) {
  const encode = (value: unknown): Uint8Array => codec?.encode(value) ?? serialize(value)
  const decode = (value: Uint8Array): unknown => codec?.decode(value) ?? deserialize(Buffer.from(value))
  const prefix = `tui.${conversationId}`
  const hostPrefix = `host.${conversationId}`
  const deliveryAddress = `${hostPrefix}.ui.delivery`
  const readyAddress = `${hostPrefix}.ui.ready`
  let stopped = false
  const queues = new Map<string, Promise<void>>()
  const subscriptions: Array<() => void> = []
  let readyHandle: string | null = null
  let deliveryHandle: string | null = null
  const receivedIds = new Map<string, string>()

  const fail = (operation: string, cause: unknown, address: string, messageId?: string) => {
    if (stopped) return
    const original = typeof cause === "object" && cause !== null
      && "source" in cause && "operation" in cause && "type" in cause
      && "message" in cause && "data" in cause && "causes" in cause
      && typeof cause.source === "string" && typeof cause.operation === "string"
      && typeof cause.type === "string" && typeof cause.message === "string"
      && Array.isArray(cause.data) && Array.isArray(cause.causes)
      ? cause as ReturnType<typeof hostError>
      : hostError(operation, "exception", cause instanceof Error ? cause.message : String(cause),
        cause instanceof Error ? [{ name: cause.name, stack: cause.stack }] : [{ cause }])
    onError(hostError(operation, "dependency_error",
      "Host to TUI Message Hub communication failed",
      [{ address, ...(messageId === undefined ? {} : { message_id: messageId }) }],
      [original]))
  }

  const queue = (address: string, value: unknown): void => {
    if (stopped) return
    const previous = queues.get(address) ?? Promise.resolve()
    const task = previous.then(async () => {
      if (!stopped) {
        const id = await hub.send(address, encode(value), deliveryAddress)
        receivedIds.set(id, address)
      }
      return undefined
    }).catch(error => { fail("ui_publish", error, address) })
    queues.set(address, task)
  }

  const delivery = async () => {
    if (!deliveryHandle) throw hostError("ui_delivery", "state_error", "UI delivery handle not registered")
    for (;;) {
      if (stopped) break
      const item = await hub.receive(deliveryHandle)
      if (item.kind !== "receipt") {
        fail("ui_delivery", hostError("ui_delivery", "protocol_error", "Expected transport receipt"), deliveryAddress, item.message_id)
        continue
      }
      const address = receivedIds.get(item.message_id)
      if (item.status === "delivered" || item.status === "failed" || item.status === "unconfirmed")
        receivedIds.delete(item.message_id)
      if (item.status === "accepted" || item.status === "delivered") continue
      fail("ui_delivery", hostError("ui_delivery", "dependency_error",
        "UI delivery was not acknowledged", [{ status: item.status }]),
      address ?? deliveryAddress, item.message_id)
    }
  }

  return {
    async activate(): Promise<void> {
      readyHandle = await hub.register(readyAddress)
      deliveryHandle = await hub.register(deliveryAddress)
      void delivery().catch(error => fail("ui_delivery", error, deliveryAddress))
    },
    async awaitUiReady(): Promise<void> {
      if (!readyHandle) throw hostError("ui_ready", "state_error", "UI ready address not registered")
      const message = await hub.receive(readyHandle)
      if (message.kind !== "data" || message.address !== readyAddress) {
        throw hostError("ui_ready", "protocol_error", "Expected TUI startup data",
          [{ address: message.address, kind: message.kind }])
      }
      const payload: unknown = decode(message.payload)
      if (typeof payload !== "object" || payload === null || !("type" in payload)
        || payload.type !== "ready" || !("conversationId" in payload)
        || payload.conversationId !== conversationId) {
        throw hostError("ui_ready", "protocol_error", "Wrong TUI identity in startup handshake",
          [{ conversation_id: conversationId }])
      }
    },
    async publishInit(data: unknown): Promise<void> {
      if (stopped) throw hostError("ui_init", "state_error", "TUI publisher is stopped")
      // Startup is not fire-and-forget: an init delivery failure must abort
      // Host bootstrap rather than strand the TUI waiting for its first frame.
      const id = await hub.send(`${prefix}.init`, encode(data), deliveryAddress)
      receivedIds.set(id, `${prefix}.init`)
    },
    publishRender<T>(source: Publisher<T>): void {
      subscriptions.push(source.subscribe(event => queue(`${prefix}.render`, event)))
    },
    publishActivity(source: Publisher<string>): void {
      subscriptions.push(source.subscribe(value => queue(`${prefix}.activity`, { value })))
    },
    publishContext<T>(source: Publisher<T>): void {
      subscriptions.push(source.subscribe(value => queue(`${prefix}.context`, value)))
    },
    /** Desktop-only live semantic deltas. CLI V2 does not call this. */
    publishLive(value: unknown): void {
      queue(`${prefix}.live`, value)
    },
    stop() {
      stopped = true
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
      receivedIds.clear()
      queues.clear()
    },
  }
}
