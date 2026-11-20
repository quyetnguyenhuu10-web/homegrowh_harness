import { test, expect } from "bun:test"
import type { DatabaseApi } from "../src/lib/database-api.contract.js"
import { createHostChatRenderBuffer } from "../src/package/host-ui-buffers.js"
import { createTerminalToolStream } from "../src/package/terminal-tool-stream.public.js"

test("TerminalRun/Write output persists and updates exactly one matching tool bubble", async () => {
  const stored = new Map<string, { bytes: Buffer[]; completed: boolean }>()
  const commits: string[] = []
  const append: NonNullable<DatabaseApi["saveTerminalResult"]> = async (
    _directory, _file, terminalId, commandId, base64,
  ) => {
    const key = `${terminalId}:${commandId}`
    commits.push(key)
    const state = stored.get(key) ?? { bytes: [], completed: false }
    if (state.completed) throw new Error("already completed")
    if (base64) state.bytes.push(Buffer.from(base64, "base64"))
    state.completed = true
    stored.set(key, state)
  }
  const read: NonNullable<DatabaseApi["readTerminalStream"]> = async (
    _directory, _file, terminalId, commandId,
  ) => {
    const state = stored.get(`${terminalId}:${commandId}`)
    return { ansiBase64: Buffer.concat(state?.bytes ?? []).toString("base64"),
      completed: state?.completed ?? false }
  }
  const rows = createHostChatRenderBuffer([
    { id: "run-1", type: "tool", name: "TerminalRun", payload: {
      action: "run", arguments: { command: "cmd one" },
      result: { terminalId: "a", commandId: 1 }, success: true,
    } },
    { id: "write-2", type: "tool", name: "TerminalWrite", payload: {
      action: "write", arguments: { command: "cmd two" },
      result: { terminalId: "a", commandId: 2 }, success: true,
    } },
  ])
  const errors: unknown[] = []
  const changes: string[] = []
  rows.subscribe(change => changes.push(change.type))
  const stream = createTerminalToolStream({ database: { saveTerminalResult: append,
    readTerminalStream: read } as DatabaseApi,
    location: () => ({ directory: ".", file: "test.db" }),
    renderBuffer: rows, onError: error => errors.push(error),
  })
  stream.onFrame({ terminalId: "a", commandId: 1, bytes: Buffer.from("\x1b[31mRED\x1b[0m"), completed: false })
  stream.onFrame({ terminalId: "a", commandId: 2, bytes: Buffer.from("GREEN"), completed: false })
  // The live tool bubble is updated synchronously without a single DB call.
  expect(commits).toEqual([])
  expect(rows.snapshot()[0]).toMatchObject({ type: "tool", payload: {
    stream: { ansiBase64: Buffer.from("\x1b[31mRED\x1b[0m").toString("base64"), completed: false },
  } })
  expect(changes).toEqual(["update", "update"])
  stream.onFrame({ terminalId: "a", commandId: 1, bytes: new Uint8Array(), completed: true })
  await stream.close()
  expect(commits).toEqual(["a:1"])
  const run = rows.snapshot()[0]
  const write = rows.snapshot()[1]
  expect(run).toMatchObject({ id: "run-1", type: "tool", name: "TerminalRun",
    payload: { stream: { completed: true } } })
  expect(write).toMatchObject({ id: "write-2", type: "tool", name: "TerminalWrite",
    payload: { stream: { completed: false } } })
  if (run?.type !== "tool" || run.name !== "TerminalRun"
    || write?.type !== "tool" || write.name !== "TerminalWrite") throw new Error("invalid rows")
  expect(Buffer.from(run.payload.stream?.ansiBase64 ?? "", "base64").toString()).toBe("\x1b[31mRED\x1b[0m")
  expect(Buffer.from(write.payload.stream?.ansiBase64 ?? "", "base64").toString()).toBe("GREEN")
  expect(rows.snapshot()).toHaveLength(2)
  expect(errors).toEqual([])
})

test("PTY output arriving before tool result attaches to its row without DB polling", async () => {
  let writes = 0
  const rows = createHostChatRenderBuffer()
  const frames = createTerminalToolStream({
    database: {
      async saveTerminalResult() { writes++ },
    },
    location: () => ({ directory: ".", file: "conversation.db" }),
    renderBuffer: rows,
    onError: error => { throw error },
  })
  const ansi = Buffer.from("\x1b[36mStreaming...\x1b[0m")
  frames.onFrame({ terminalId: "t-1", commandId: 7, bytes: ansi, completed: false })
  expect(writes).toBe(0)
  rows.push({ id: "tool-7", type: "tool", name: "TerminalWrite", payload: {
    action: "write", arguments: { command: "bun test" }, result: { terminalId: "t-1", commandId: 7 },
    success: true,
  } })
  expect(rows.snapshot()).toHaveLength(1)
  expect(rows.snapshot()[0]).toMatchObject({ id: "tool-7", payload: { stream: {
    ansiBase64: ansi.toString("base64"), completed: false,
  } } })
  frames.onFrame({ terminalId: "t-1", commandId: 7, bytes: Buffer.from("\nPASS"), completed: false })
  expect(writes).toBe(0)
  expect(rows.snapshot()[0]).toMatchObject({ id: "tool-7", payload: { stream: {
    ansiBase64: Buffer.concat([ansi, Buffer.from("\nPASS")]).toString("base64"), completed: false,
  } } })
  frames.onFrame({ terminalId: "t-1", commandId: 7, bytes: new Uint8Array(), completed: true })
  await frames.close()
  expect(writes).toBe(1)
  expect(rows.snapshot()).toHaveLength(1)
  expect(rows.snapshot()[0]).toMatchObject({ id: "tool-7", payload: { stream: { completed: true } } })
})

test("terminal output over the old 512 KiB cap is preserved in UI and DB", async () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 0x58)
  const saved: { value: Buffer | null } = { value: null }
  const rows = createHostChatRenderBuffer([{
    id: "large-terminal", type: "tool", name: "TerminalRun",
    payload: { action: "run", arguments: { command: "large-output" },
      result: { terminalId: "term-large", commandId: 1 }, success: true },
  }])
  const stream = createTerminalToolStream({
    database: { async saveTerminalResult(_directory, _file, _terminalId, _commandId, base64) {
      saved.value = Buffer.from(base64, "base64")
    } },
    location: () => ({ directory: ".", file: "test.db" }),
    renderBuffer: rows,
    onError: cause => { throw cause },
  })
  stream.onFrame({ terminalId: "term-large", commandId: 1,
    bytes: bytes.subarray(0, 1024 * 1024), completed: false })
  stream.onFrame({ terminalId: "term-large", commandId: 1,
    bytes: bytes.subarray(1024 * 1024), completed: false })
  stream.onFrame({ terminalId: "term-large", commandId: 1,
    bytes: new Uint8Array(), completed: true })
  await stream.close()
  const row = rows.snapshot()[0]
  expect(row?.type).toBe("tool")
  if (row?.type !== "tool") throw Error("expected tool")
  if (!("stream" in row.payload)) throw Error("expected terminal stream payload")
  expect(Buffer.from(row.payload.stream?.ansiBase64 ?? "", "base64").equals(bytes)).toBe(true)
  expect(saved.value?.equals(bytes) ?? false).toBe(true)
})
