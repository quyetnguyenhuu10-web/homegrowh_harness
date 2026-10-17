import type { DatabaseApi } from "../lib/database-api.js"
import type { ChatRenderItem, MutableChatRenderBuffer } from "./ui-contract.js"
import { hostError } from "../error.js"

export type CommandStreamFrame = {
  terminalId: string
  commandId: number
  bytes: Uint8Array
  completed: boolean
}

type TerminalRow = Extract<ChatRenderItem, { type: "tool"; name: "TerminalRun" | "TerminalWrite" }>
type StreamState = { terminalId: string; commandId: number; bytes: Buffer; completed: boolean }

/**
 * Host owns each command's in-memory ANSI buffer. PTY frames update the UI
 * directly; DB is written exactly once, after native command completion.
 * The tool-result row may arrive after the first (or final) PTY frame.
 */
export function createTerminalToolStream(options: {
  database: Pick<DatabaseApi, "saveTerminalResult">
  location: () => { directory: string; file: string }
  renderBuffer: MutableChatRenderBuffer
  onError: (error: unknown) => void
}) {
  const commands = new Map<string, StreamState>()
  let closed = false
  let writes = Promise.resolve()
  const key = (terminalId: string, commandId: number) => JSON.stringify([terminalId, commandId])
  const terminalRow = (item: ChatRenderItem): item is TerminalRow =>
    item.type === "tool" && (item.name === "TerminalRun" || item.name === "TerminalWrite")

  const synchronize = (): void => {
    for (const row of options.renderBuffer.snapshot()) {
      if (!terminalRow(row) || row.id === undefined) continue
      const terminalId = row.payload.result?.terminalId
      const commandId = row.payload.result?.commandId
      if (typeof terminalId !== "string" || typeof commandId !== "number") continue
      const state = commands.get(key(terminalId, commandId))
      if (state === undefined) continue
      const stream = { ansiBase64: state.bytes.toString("base64"), completed: state.completed }
      if (row.payload.stream?.ansiBase64 === stream.ansiBase64
        && row.payload.stream.completed === stream.completed) continue
      options.renderBuffer.update(row.id, { ...row, payload: { ...row.payload, stream } })
    }
  }
  // A tool-result row may arrive after PTY output or completion.
  const unsubscribe = options.renderBuffer.subscribe(change => {
    if (change.type !== "error_banner") synchronize()
  })

  return {
    onFrame(frame: CommandStreamFrame): void {
      if (closed) return
      if (!frame.terminalId || !Number.isSafeInteger(frame.commandId) || frame.commandId <= 0) {
        options.onError(hostError("terminal_stream", "protocol_error", "Invalid terminal command identity"))
        return
      }
      const identity = key(frame.terminalId, frame.commandId)
      const state = commands.get(identity) ?? {
        terminalId: frame.terminalId, commandId: frame.commandId,
        bytes: Buffer.alloc(0), completed: false,
      }
      if (state.completed) {
        options.onError(hostError("terminal_stream", "protocol_error", "Received data after command completion"))
        return
      }
      if (frame.bytes.length > 0) {
        state.bytes = Buffer.concat([state.bytes, frame.bytes])
      }
      if (frame.completed) state.completed = true
      commands.set(identity, state)
      synchronize()
      if (!frame.completed) return

      // A single durable commit, only after native process completion.
      writes = writes.then(async () => {
        const persist = options.database.saveTerminalResult
        if (!persist) throw hostError("terminal_result", "dependency_error",
          "Database plugin has no terminal-result API")
        const { directory, file } = options.location()
        await persist(directory, file, state.terminalId, state.commandId,
          state.bytes.toString("base64"))
        return undefined
      }).catch(options.onError)
    },
    async close(): Promise<void> {
      closed = true
      unsubscribe()
      await writes
      commands.clear()
    },
  }
}
