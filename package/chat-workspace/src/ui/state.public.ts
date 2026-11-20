import { createChatClientState } from "@hh/chat-client/state"
import type { ClientRenderBuffer, ClientRow, ClientError } from "@hh/chat-client/types"
import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state"
import type { ChatRenderItem } from "@hh/chat-ui-react/types"
import { createChatContextUsageBuffer, createChatRenderBuffer } from "@hh/chat-presentation-core/buffers"
import { createConversationActivityState } from "@hh/chat-presentation-core/activity"
import { assembleDesktopUiState } from "./state.js"

/** Public composition is the only owner of SDK/UI/protocol integration.
 * The private viewport state implementation receives real capabilities,
 * never imports another subsystem's live module. Wire validation is supplied
 * by the outer Desktop owner, which already owns the protocol implementation. */
export function createDesktopUiState(protocol: {
  error(operation: string, message: string, data?: unknown[]): ClientError
  isRenderItem(value: unknown): value is ClientRow
}) {
  return assembleDesktopUiState({
    createClientState: createChatClientState,
    // Protocol Client SDK accepts a wider tool union than the React renderer.
    // The wire validator narrows rows before use; mutations share identity.
    createRenderBuffer: () => {
      const buffer = createChatRenderBuffer<ChatRenderItem>([])
      return buffer as typeof buffer & ClientRenderBuffer
    },
    navigation: createConversationNavigationState(),
    activity: createConversationActivityState(),
    contextUsage: createChatContextUsageBuffer({ used: null, limit: 0 }),
    isRow: protocol.isRenderItem,
    error: protocol.error,
  })
}
