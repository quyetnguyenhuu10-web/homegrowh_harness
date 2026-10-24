import type { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"
import type {
  ChatInput, ChatRequestBuffer, MutableChatRenderBuffer,
  MutableChatActivityBuffer, MutableChatContextUsageBuffer,
} from "./chat_container/types.js"

export type TuiHubConnection = Pick<HubChannel, "register" | "send" | "receive" | "close">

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

