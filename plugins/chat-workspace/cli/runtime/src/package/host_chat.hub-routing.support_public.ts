import { deserialize } from "node:v8"
import { hostError, type HHError } from "../error.shared_leaf.js"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"
import type { RunnerHubTransport } from "./session-runner.contract.js"
import type { ChatInput, ChatPageRequest } from "./ui-contract.js"
import type { ChatHubRouting } from "./chat-orchestrator.hub-routing.contract.js";


/** Host registers only receivers. Independent TUI owns its sender and delivery receipts. */
type HubChannel = Pick<RunnerHubTransport, "register" | "receive">
export type { ChatHubRouting } from "./chat-orchestrator.hub-routing.contract.js";
export type ChatHubRoutingOptions = {
  hub: HubChannel
  conversationId: string
  normalizeError(cause: unknown, context: { source: string; operation: string }): HHError
  decodePayload?: (payload: Uint8Array) => unknown
  onInput(input: ChatInput): void
  onPage(request: ChatPageRequest): void
  onError(error: unknown, operation: string): void
}
function decodeInput(payload: Uint8Array, decode: (payload: Uint8Array) => unknown): ChatInput {
  const value: unknown = decode(payload)
  if (!isJsonObject(value) || value.type !== "send"
    || typeof value.id !== "string"
    || typeof value.text !== "string"
    || !isJsonObject(value.items)) {
    throw hostError("receive_chat_input", "protocol_error", "Message Hub delivered an invalid ChatInput")
  }
  return { type: "send", id: value.id, text: value.text, items: value.items }
}
function decodePage(payload: Uint8Array, decode: (payload: Uint8Array) => unknown): ChatPageRequest {
  const value: unknown = decode(payload)
  if (!isJsonObject(value) || value.type !== "page"
    || typeof value.requestId !== "number"
    || !Number.isSafeInteger(value.requestId) || value.requestId < 0
    || (value.direction !== "older" && value.direction !== "newer")) {
    throw hostError("receive_chat_page", "protocol_error", "Message Hub delivered an invalid ChatPageRequest")
  }
  return { type: "page", requestId: value.requestId, direction: value.direction }
}

export function createChatHubRouting(options: ChatHubRoutingOptions): ChatHubRouting {
  const decode = options.decodePayload ?? (value => deserialize(Buffer.from(value)))
  const sendAddress = `host.${options.conversationId}.send`
  const pageAddress = `host.${options.conversationId}.page`
  let stopped = false
  let activation: Promise<void> | null = null
  const report = (operation: string, cause: unknown, address: string, messageId?: string): void => {
    const root = options.normalizeError(cause, { source: "host_cli", operation })
    const error = hostError(operation, "dependency_error", "Message Hub chat routing failed",
      [{ address, conversation_id: options.conversationId, ...(messageId ? { message_id: messageId } : {}) }], [root])
    try { options.onError(error, operation) } catch {
      // Error reporting does not change delivery nor poison the next command.
    }
  }
  const receive = async <T>(
    handle: string, address: string,
    decodeMessage: (payload: Uint8Array) => T, dispatch: (value: T) => void,
  ): Promise<void> => {
    for (;;) {
      if (stopped) return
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
        dispatch(decodeMessage(message.payload))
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
      void receive(sendHandle, sendAddress, value => decodeInput(value, decode), input => options.onInput(input))
        .catch(error => { if (!stopped) report("message_hub_receive", error, sendAddress) })
      void receive(pageHandle, pageAddress, value => decodePage(value, decode), request => options.onPage(request))
        .catch(error => { if (!stopped) report("message_hub_receive", error, pageAddress) })
    })()
    return activation
  }
  return { activate, stop() { stopped = true } }
}
