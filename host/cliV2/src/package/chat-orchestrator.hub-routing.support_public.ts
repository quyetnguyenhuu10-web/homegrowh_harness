import { deserialize } from "node:v8"
import { normalize_error } from "../../../../package/error_contract/error.mjs"
import { hostError } from "../error.js"
import type { HubChannel } from "./hub-channel.js"
import type { ChatInput, ChatPageRequest } from "./ui-contract.js"

/** Host registers only receivers. Independent TUI owns its sender and delivery receipts. */
export type ChatHubRouting = {
  activate(): Promise<void>
  stop(): void
}
export type ChatHubRoutingOptions = {
  hub: HubChannel
  conversationId: string
  decodePayload?: (payload: Uint8Array) => unknown
  onInput(input: ChatInput): void
  onPage(request: ChatPageRequest): void
  onError(error: unknown, operation: string): void
}
function decodeInput(payload: Uint8Array, decode: (payload: Uint8Array) => unknown): ChatInput {
  const value: unknown = decode(payload)
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || !("type" in value) || value.type !== "send"
    || !("id" in value) || typeof value.id !== "string"
    || !("text" in value) || typeof value.text !== "string"
    || !("items" in value) || typeof value.items !== "object"
    || value.items === null || Array.isArray(value.items)) {
    throw hostError("receive_chat_input", "protocol_error", "Message Hub delivered an invalid ChatInput")
  }
  return value as ChatInput
}
function decodePage(payload: Uint8Array, decode: (payload: Uint8Array) => unknown): ChatPageRequest {
  const value: unknown = decode(payload)
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || !("type" in value) || value.type !== "page"
    || !("requestId" in value) || typeof value.requestId !== "number"
    || !Number.isSafeInteger(value.requestId) || value.requestId < 0
    || !("direction" in value) || (value.direction !== "older" && value.direction !== "newer")) {
    throw hostError("receive_chat_page", "protocol_error", "Message Hub delivered an invalid ChatPageRequest")
  }
  return value as ChatPageRequest
}

export function createChatHubRouting(options: ChatHubRoutingOptions): ChatHubRouting {
  const decode = options.decodePayload ?? (value => deserialize(Buffer.from(value)))
  const sendAddress = `host.${options.conversationId}.send`
  const pageAddress = `host.${options.conversationId}.page`
  let stopped = false
  let activation: Promise<void> | null = null
  const report = (operation: string, cause: unknown, address: string, messageId?: string): void => {
    const root = normalize_error(cause, { source: "host_cli", operation })
    const error = hostError(operation, "dependency_error", "Message Hub chat routing failed",
      [{ address, conversation_id: options.conversationId, ...(messageId ? { message_id: messageId } : {}) }], [root])
    try { options.onError(error, operation) } catch {
      // Error reporting does not change delivery nor poison the next command.
    }
  }
  const receive = async <T>(
    handle: string, address: string,
    decode: (payload: Uint8Array) => T, dispatch: (value: T) => void,
  ): Promise<void> => {
    while (!stopped) {
      let message: Awaited<ReturnType<HubChannel["receive"]>>
      try { message = await options.hub.receive(handle) }
      catch (error) {
        if (!stopped) report("message_hub_receive", error, address)
        return
      }
      if (stopped) return
      try {
        if (message.kind !== "data" || message.address !== address) {
          throw hostError("message_hub_receive", "protocol_error", "Unexpected Message Hub data envelope",
            [{ address: message.address, kind: message.kind, message_id: message.message_id, expected_address: address }])
        }
        // In particular, /cancel reaches the Host direct input handler without
        // waiting for the normal Send's Session queue.
        dispatch(decode(message.payload))
      } catch (cause) {
        report("message_hub_dispatch", cause, address, message.message_id)
      }
    }
  }
  const activate = (): Promise<void> => {
    if (activation) return activation
    activation = (async () => {
      if (stopped) throw hostError("activate_chat_hub", "state_error", "Chat routing has stopped")
      const sendHandle = await options.hub.register(sendAddress)
      const pageHandle = await options.hub.register(pageAddress)
      if (stopped) return
      void receive(sendHandle, sendAddress, value => decodeInput(value, decode), options.onInput)
        .catch(error => { if (!stopped) report("message_hub_receive", error, sendAddress) })
      void receive(pageHandle, pageAddress, value => decodePage(value, decode), options.onPage)
        .catch(error => { if (!stopped) report("message_hub_receive", error, pageAddress) })
    })()
    return activation
  }
  return { activate, stop() { stopped = true } }
}
