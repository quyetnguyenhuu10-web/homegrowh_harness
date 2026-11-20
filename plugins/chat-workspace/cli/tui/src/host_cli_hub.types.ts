import type {
  ChatInput, ChatRequestBuffer, MutableChatRenderBuffer,
  MutableChatActivityBuffer, MutableChatContextUsageBuffer,
} from "./chat_container/types.js"

// TUI owns only these four Hub capabilities. The native transport and its
// binary framing remain entirely owned by the Host's Message Hub client.
export type TuiHubMessage = {
  kind: "data" | "receipt"
  message_id: string
  address: string
  status: string
  payload: Uint8Array
}

export type TuiHubConnection = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, reply_address?: string): Promise<string>
  receive(handle: string): Promise<TuiHubMessage>
  close(): void
}

export type TuiBootstrapInit = {
  models: readonly {
    model_id: string; name: string; provider: string; context_limit?: number
    reasoning_efforts?: readonly string[]; reasoning_effort?: string
  }[]
  activeModelId: string
  accessOptions: readonly { id: string; description: string }[]
  activeAccessId?: string
  placeholder?: string
}

export type TuiHubRuntime = {
  ready: Promise<TuiBootstrapInit>
  renderBuffer: MutableChatRenderBuffer
  activityBuffer: MutableChatActivityBuffer
  contextUsageBuffer: MutableChatContextUsageBuffer
  inputBuffer: { push(input: ChatInput): void }
  requestBuffer: ChatRequestBuffer
  stop(): void
}

