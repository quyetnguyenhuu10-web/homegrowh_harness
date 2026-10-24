import { createRuntimeState, type RuntimeState } from "../../internal/session/dist/session.public.js"
import { error, object } from "../protocol.public.js"

/** Cold conversation restore, owned by the Chat Workspace backend, not by a
 * per-Send Session or renderer page. Read bounded raw DB pages backwards until
 * the newest successful todowrite result, including a completed/empty clear.
 * Never infer successful writes from tool arguments, summaries or UI rows.
 */
export async function restoreRuntimeState(
  readPage: (cursor: { before_row_position?: bigint; limit: number }) => Promise<unknown>,
): Promise<RuntimeState> {
  const state = createRuntimeState()
  let before: bigint | undefined
  for (;;) {
    const page = await readPage({ limit: 128, ...(before === undefined ? {} : { before_row_position: before }) })
    if (!object(page) || !Array.isArray(page.events) || typeof page.has_older !== "boolean")
      throw error("restore_runtime_todos", "Invalid database event page")
    const events: unknown[] = page.events
    let oldest = before
    for (const event of [...events].reverse()) {
      if (!object(event) || !(typeof event.row_position === "bigint" && event.row_position > 0n
        || typeof event.row_position === "number" && Number.isSafeInteger(event.row_position) && event.row_position > 0))
        throw error("restore_runtime_todos", "Invalid event row position")
      const position = BigInt(event.row_position)
      if (oldest !== undefined && position >= oldest)
        throw error("restore_runtime_todos", "Database event page did not advance backwards")
      oldest = position
      if (event.source !== "sessions_v2" || event.type !== "tool_result" || !object(event.data)
        || !object(event.data.result) || typeof event.data.result.content !== "string") continue
      let body: unknown
      try { body = JSON.parse(event.data.result.content) }
      catch { continue } // Other tools may return non-JSON content.
      if (!object(body)) continue
      const tool = body.tool
      const name = typeof tool === "string" ? tool
        : object(tool) && object(tool.function) ? tool.function.name : undefined
      if (name !== "todowrite") continue
      // Failed writes must not shadow a preceding successful durable value.
      // A successful empty/all-completed value DOES shadow it, even though it
      // will be omitted by the model-context snapshot policy.
      if (state.acceptTodoResult(event.data.result)) return state
    }
    if (!page.has_older) return state
    if (oldest === undefined || oldest === before)
      throw error("restore_runtime_todos", "Database returned an empty page with older events")
    before = oldest
  }
}
