import { parentPort } from "node:worker_threads"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"

if (!parentPort) throw Error("Conversation Store worker requires parentPort")

// Database IO owns this thread alone. No Session, timeline, tool or renderer
// state crosses into it: each reply is only a storage Result/ACK.
const database = createConversationStore()
parentPort.on("message", async request => {
  const { id, operation, input } = request ?? {}
  if (!Number.isSafeInteger(id) || id < 1 || typeof operation !== "string") return
  try {
    const result = await database.invoke(operation, input)
    parentPort.postMessage({ id, result })
  } catch (cause) {
    const issue = cause && typeof cause === "object" && typeof cause.source === "string"
      && typeof cause.operation === "string" && typeof cause.type === "string"
      && typeof cause.message === "string" && Array.isArray(cause.data) && Array.isArray(cause.causes)
      ? cause : { source: "database", operation, type: "dependency_error",
        message: cause instanceof Error ? cause.message : String(cause),
        data: [], causes: [] }
    parentPort.postMessage({ id, result: { value: null, error: issue } })
  }
})
