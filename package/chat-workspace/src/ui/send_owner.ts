import type { RecoveryStorage, RecoverableSend, ChatSendOwner } from "@hh/chat-client/types"
import type { ProtocolError } from "@hh/desktop-protocol/types"
export type { RecoverableSend };

/** Retain the existing durable ledger; the SDK's duration row now presents
 * ongoing work, so do not publish the obsolete generic calling-model label. */

/** Only Send intent/ack belongs here, not duplicated model/tool status. */
export function createUiSendOwner(store: RecoveryStorage, onRecover: (draft: RecoverableSend) => void,
  error: (operation: string, message: string, data?: unknown[]) => ProtocolError,
  createChatSendOwner: (store: RecoveryStorage, recover: (draft: RecoverableSend) => void,
    options: { storageKey: string; callingStatus: string;
      error: (operation: string, message: string, data?: unknown[]) => ProtocolError }) => ChatSendOwner) {
  return createChatSendOwner(store, onRecover, {
    storageKey: "hh.chat_workspace.unsettled_sends.v1", callingStatus: "", error,
  })
}
