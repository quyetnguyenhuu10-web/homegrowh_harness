import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"
import type { SendLifecyclePort } from "./send_lifecycle_owner.contract.js"

type SendOwner = SendLifecyclePort<HHError>

function combined(owner: SendOwner, primary: unknown, cleanup: unknown,
  operation: "close_runtime" | "handoff" = "close_runtime"): HHError {
  return {
    source: "chat_workspace", operation: "send_lifecycle",
    type: "dependency_error", message: "Send execution and owner cleanup both failed",
    data: [{ conversationId: owner.conversationId, sendId: owner.sendId }],
    causes: [
      owner.normalize(primary, "send"),
      owner.normalize(cleanup, operation),
    ],
  }
}

/**
 * Chat Workspace's single per-Send owner. RAII-style async scope:
 * execution -> native close/release proof -> RAM handoff -> activity.
 *
 * Session V2 normally issues the native close command in its own finally.
 * If its cleanup fails or an error escapes it, the owner explicitly requests
 * close_runtime for the still-owned runtime. Do not produce synthetic native
 * events or unlock the Send without an acknowledged close and RAM handoff.
 */
async function settle(owner: SendOwner): Promise<void> {
  let failure: unknown
  try {
    await owner.execute()
  } catch (cause) {
    if (!owner.cancelledBeforeNative(cause)) failure = cause
  } finally {
    // A surviving lease is a cleanup defect even if execute() returned normally.
    // Its existence is not evidence that a native Session finished.
    const runtimeId = owner.runtimeId()
    if (runtimeId !== undefined) {
      try { owner.closing() }
      catch (cause) { failure = failure === undefined ? cause : combined(owner, failure, cause, "handoff") }
      if (failure === undefined)
        failure = { source: "chat_workspace", operation: "send_lifecycle", type: "state_error",
          message: "Native runtime remained owned when Send execution ended",
          data: [{ conversationId: owner.conversationId, sendId: owner.sendId }],
          causes: [] } satisfies HHError
      try { await owner.closeRuntime(runtimeId) }
      catch (cause) { failure = combined(owner, failure, cause) }
    }
  }
  // An unsuccessful close must not manufacture a Session completion or free
  // RAM which may still be receiving events from a live native process.
  if (owner.runtimeId() !== undefined) {
    const pending = { source: "chat_workspace", operation: "send_lifecycle",
      type: "state_error", message: "Native runtime closure has not been confirmed; Send remains owned",
      data: [{ conversationId: owner.conversationId, sendId: owner.sendId,
        runtimeId: String(owner.runtimeId()) }], causes: [] } satisfies HHError
    owner.report(failure === undefined ? pending : combined(owner, failure, pending))
    owner.unresolved()
    return
  }
  try { await owner.handoff(failure !== undefined) }
  catch (cause) {
    failure = failure === undefined ? cause : combined(owner, failure, cause, "handoff")
    owner.report(failure)
    owner.unresolved()
    return
  }
  if (failure !== undefined) owner.report(failure)
  owner.activity(failure === undefined ? "completed" : "failed")
}

export async function runOwnedSend(owner: SendOwner): Promise<void> {
  try { await settle(owner) }
  finally { owner.finalize() }
}
