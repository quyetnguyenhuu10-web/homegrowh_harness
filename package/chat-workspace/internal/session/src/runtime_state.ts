import { error } from "./session.validate.js"

type RecordValue = Record<string, unknown>
const record = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type Todo = { content: string; status: string; priority: string }
type Command = {
  terminalId: string; commandId: string; command: string
  status: "running" | "completed" | "failed" | "killed"
  exitCode: number | null
  firstVisibleAt: number | null
}
const retentionMs = 5 * 60 * 1000
const commandStatus = (value: unknown): value is Command["status"] =>
  value === "running" || value === "completed" || value === "failed" || value === "killed"

/** todowrite owns a full replacement group, not a stream of isolated items.
 * A partly unfinished group must preserve every task for model continuity.
 * Hide the whole group only when every task has status "completed" (or it is
 * empty). Retain the canonical group in RAM for a later tool update/DB replay.
 */
function visibleTodoGroup(group: readonly Todo[] | null): readonly Todo[] | null {
  return group !== null && group.some(todo => todo.status !== "completed") ? group : null
}

/** Conversation-owned RAM. Terminal clocks are volatile; TODO can be seeded
 * from the latest successful durable todowrite result by the backend owner.
 * Native status updates do not start the visibility clock. Only a successfully
 * started provider Request commits first visibility. Each snapshot is a string
 * value, independent of subsequent tool writes and native completions.
 */
export function createRuntimeState() {
  const commands = new Map<string, Command>()
  let todos: Todo[] | null = null
  return {
    updateTerminals(value: unknown) {
      if (!Array.isArray(value))
        throw error("runtime_terminals", "protocol_error", "Expected command state array")
      const next = new Map<string, Command>()
      for (const entry of value) {
        if (!record(entry) || typeof entry.terminalId !== "string" || !entry.terminalId
          || typeof entry.commandId !== "string" || !/^[1-9][0-9]*$/.test(entry.commandId)
          || typeof entry.command !== "string"
          || !commandStatus(entry.status)
          || !(entry.exitCode === null || typeof entry.exitCode === "number" && Number.isInteger(entry.exitCode)))
          throw error("runtime_terminals", "protocol_error", "Invalid native command state", [entry])
        const key = `${entry.terminalId}/${entry.commandId}`
        if (next.has(key)) throw error("runtime_terminals", "protocol_error", "Duplicate command identity", [entry])
        next.set(key, { terminalId: entry.terminalId, commandId: entry.commandId, command: entry.command,
          status: entry.status, exitCode: entry.exitCode, firstVisibleAt: commands.get(key)?.firstVisibleAt ?? null })
      }
      commands.clear()
      for (const [key, entry] of next) commands.set(key, entry)
    },
    /** Only the successful tool's canonical metadata is authoritative. Failed
     * writes leave the previous state intact; [] is an explicit clear.
     * Status/priority are strings because that is what todowrite actually accepts.
     */
    acceptTodoResult(message: unknown) {
      if (!record(message) || typeof message.content !== "string")
        throw error("runtime_todos", "protocol_error", "Invalid todowrite result message")
      let body: unknown
      try { body = JSON.parse(message.content) }
      catch { throw error("runtime_todos", "protocol_error", "Invalid todowrite result JSON") }
      if (!record(body) || !Array.isArray(body.results) || body.results.length !== 1
        || !record(body.results[0]) || typeof body.results[0].ok !== "boolean")
        throw error("runtime_todos", "protocol_error", "Invalid todowrite result envelope")
      const result = body.results[0]
      if (!result.ok) return false
      if (!record(result.value) || !record(result.value.metadata)
        || !Array.isArray(result.value.metadata.todos))
        throw error("runtime_todos", "protocol_error", "Successful todowrite has no metadata.todos")
      const next: Todo[] = []
      for (const item of result.value.metadata.todos) {
        if (!record(item) || typeof item.content !== "string" || !item.content.trim()
          || typeof item.status !== "string" || !item.status.trim()
          || typeof item.priority !== "string" || !item.priority.trim())
          throw error("runtime_todos", "protocol_error", "Invalid canonical todo item", [item])
        next.push({ content: item.content, status: item.status, priority: item.priority })
      }
      todos = next
      return true
    },
    snapshot(now: number) {
      const visible = [...commands.values()].filter(entry => entry.status === "running"
        || entry.firstVisibleAt === null || now - entry.firstVisibleAt < retentionMs)
      // JSON quoting preserves newlines and literal tool values without inventing
      // presentation-only states. Escaping angle brackets prevents closing tags
      // inside arbitrary command/task content from breaking the envelope.
      const activeTodos = visibleTodoGroup(todos)
      const payload = JSON.stringify({
        terminals: visible.map(entry => ({ terminalId: entry.terminalId, commandId: entry.commandId,
          command: entry.command, status: entry.status, exitCode: entry.exitCode })),
        ...(activeTodos === null ? {} : { todos: activeTodos }),
      }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
      const text = visible.length === 0 && activeTodos === null ? ""
        : `<runtime_state>\n${payload}\n</runtime_state>`
      return {
        text,
        commit(firstVisibleAt: number) {
          for (const entry of visible)
            if (entry.status !== "running" && entry.firstVisibleAt === null)
              entry.firstVisibleAt = firstVisibleAt
        },
      }
    },
  }
}
export type RuntimeState = ReturnType<typeof createRuntimeState>
