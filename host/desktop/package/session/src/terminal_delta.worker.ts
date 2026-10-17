import { parentPort } from "node:worker_threads"

if (!parentPort) throw new Error("Terminal delta worker must run in a worker thread")

type Frame = {
  conversationId: string
  terminalId: string
  commandId: number
  kind: "output" | "completed"
  bytesBase64: string
}
type Request =
  | { type: "push"; frame: Frame }
  | { type: "read"; id: number; conversationId: string; drain: boolean }
  | { type: "batch"; id: number; conversationId: string }
  | { type: "ack"; id: number; conversationId: string; cursor: number }

// One physical thread holds many independent conversation buffers.
// Frames for a given conversation are ordered by its single worker mailbox.
type Queue = { frames: Frame[]; acknowledged: number; lastRead: number }
const buffers = new Map<string, Queue>()
parentPort.on("message", (request: Request) => {
  if (request.type === "push") {
    const queue = buffers.get(request.frame.conversationId) ?? { frames: [], acknowledged: 0, lastRead: 0 }
    queue.frames.push(request.frame)
    buffers.set(request.frame.conversationId, queue)
    return
  }
  const queue = buffers.get(request.conversationId) ?? { frames: [], acknowledged: 0, lastRead: 0 }
  buffers.set(request.conversationId, queue)
  if (request.type === "batch") {
    queue.lastRead = queue.acknowledged + queue.frames.length
    parentPort!.postMessage({ id: request.id, batch: {
      after: queue.acknowledged, through: queue.lastRead, frames: queue.frames,
    } })
    return
  }
  if (request.type === "ack") {
    if (!Number.isSafeInteger(request.cursor) || request.cursor < queue.acknowledged || request.cursor > queue.lastRead) {
      parentPort!.postMessage({ id: request.id, error: { source: "desktop_terminal_inbox", operation: "ack",
        type: "state_error", message: "ACK must cover an observed cursor of this conversation", data: [{ cursor: request.cursor }], causes: [] } })
      return
    }
    queue.frames.splice(0, request.cursor - queue.acknowledged)
    queue.acknowledged = request.cursor
    parentPort!.postMessage({ id: request.id, acknowledged: request.cursor })
    return
  }
  if (request.type === "read") {
    // Reading never acknowledges processing. Legacy drain is now non-destructive.
    parentPort!.postMessage({ id: request.id, frames: queue.frames })
  }
})
