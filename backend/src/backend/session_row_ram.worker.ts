import { parentPort, threadId } from "node:worker_threads"
import type { ChatRenderItem, ProtocolError } from "@hh/desktop-protocol/types"

type Owner = { owner: string }
type Restore = Owner & {
  history: readonly ChatRenderItem[]
  direction?: "latest" | "older" | "newer"
  ordinals?: readonly bigint[]
}

type Timeline = {
  begin(sendId: string): void
  remember(row: ChatRenderItem): ChatRenderItem
  remove(rowId: string): void
  get(id: string): ChatRenderItem | undefined
  has(id: string): boolean
  rows(): ChatRenderItem[]
  activeRows(): ChatRenderItem[]
  restoreRows(history: readonly ChatRenderItem[], direction?: "latest" | "older" | "newer",
    ordinals?: readonly bigint[]): void
  handoff(sendId: string, remove?: (row: ChatRenderItem) => boolean): void
  isActive(): boolean
  size(): number
  evictPersisted(visibleIds: readonly string[], tailRows: number): number
}

/** One native-thread RAM owner. The Worker Public entry composes the real
 * Timeline SDK and canonical error normalizer; no model, row cache or
 * converter is duplicated and native MessagePort/ACK isolation is unchanged.
 * This implementation cannot load another owner's Public runtime. */
export function installSessionRowWorker(ports: {
  createConversationTimeline(options: { copy(row: ChatRenderItem): ChatRenderItem }): Timeline
  normalizeError(cause: unknown, context: {
    source: string; operation: string; data?: unknown[]
  }): ProtocolError
}): void {
const { createConversationTimeline, normalizeError: normalize_error } = ports
if (!parentPort) throw Error("Session row worker requires a worker_threads parent")
const port = parentPort

// The SDK's single ordered timeline lives INSIDE its owning worker. The
// application retains its four-worker routing/IPC policy; no second row cache.
const owners = new Map<string, Timeline>()
const storeFor = (owner: string) => {
  let store = owners.get(owner)
  if (!store) {
    // Worker.postMessage already clones both boundaries. An identity copier
    // transfers those worker-owned values without another payload-sized clone.
    store = createConversationTimeline({ copy: row => row })
    owners.set(owner, store)
  }
  return store
}
const operations = {
  begin({ owner, sendId }: Owner & { sendId: string }) { storeFor(owner).begin(sendId) },
  remember({ owner, row }: Owner & { row: ChatRenderItem }) { return storeFor(owner).remember(row) },
  remove({ owner, rowId }: Owner & { rowId: string }) { storeFor(owner).remove(rowId) },
  get({ owner, id }: Owner & { id: string }) { return storeFor(owner).get(id) },
  has({ owner, id }: Owner & { id: string }) { return storeFor(owner).has(id) },
  rows({ owner }: Owner) { return storeFor(owner).rows() },
  activeRows({ owner }: Owner) { return storeFor(owner).activeRows() },
  restoreRows({ owner, history, direction, ordinals }: Restore) {
    storeFor(owner).restoreRows(history, direction, ordinals)
  },
  handoff({ owner, sendId, retractUserMessage }: Owner & { sendId: string; retractUserMessage?: boolean }) {
    storeFor(owner).handoff(sendId, retractUserMessage
      ? row => row.type === "user" && row.inputId === sendId : undefined)
  },
  compact({ owner, visibleIds, maxRows }: Owner & { visibleIds: string[]; maxRows: number }) {
    const timeline = owners.get(owner)
    if (!timeline || timeline.isActive()) return timeline?.size() ?? 0
    if (timeline.size() <= maxRows) return timeline.size()
    // Exactly ONE timeline/RenderBuffer stays owned by this worker. The SDK
    // evicts persisted data in-place, keeping each mounted viewport's anchors
    // plus a 120-row tail for the next Send. No second timeline, cloned
    // history or worker-to-Host payload is created.
    return timeline.evictPersisted(visibleIds, Math.min(maxRows, 120))
  },
  forget({ owner }: Owner) { owners.delete(owner) },
  inspect() { return { threadId, ownerCount: owners.size } },
}

type WorkerRequest = { [K in keyof typeof operations]: {
  id: number; operation: K; args: Parameters<(typeof operations)[K]> extends []
    ? Record<string, never> : Parameters<(typeof operations)[K]>[0]
} }[keyof typeof operations]

port.on("message", (request: WorkerRequest) => {
  const { id, operation } = request
  try {
    let value: unknown
    switch (request.operation) {
      case "begin": value = operations.begin(request.args); break
      case "remember": value = operations.remember(request.args); break
      case "remove": value = operations.remove(request.args); break
      case "get": value = operations.get(request.args); break
      case "has": value = operations.has(request.args); break
      case "rows": value = operations.rows(request.args); break
      case "activeRows": value = operations.activeRows(request.args); break
      case "restoreRows": value = operations.restoreRows(request.args); break
      case "handoff": value = operations.handoff(request.args); break
      case "compact": value = operations.compact(request.args); break
      case "forget": value = operations.forget(request.args); break
      case "inspect": value = operations.inspect(); break
      default: throw Error("Unknown Session row worker operation")
    }
    port.postMessage({ id, ok: true, value })
  } catch (cause) {
    port.postMessage({ id, ok: false, failure: normalize_error(cause, {
      source: "chat_workspace", operation, data: [{ threadId }],
    }) })
  }
})
}
