import { test, expect } from "bun:test"
import { Encoder, Decoder } from "cbor-x"
import { ChatTerminalReplyAssembler, createChatTerminalDeltaPump, runChatTerminalCommand } from
  "../src/backend/terminal_native_owner.public.js"

// The Root-local terminal reply parser has been removed. Keep its original
// CBOR/multipart regression cases against Chat's actual terminal owner.
test("Chat terminal reply assembler accepts the original small CBOR response", () => {
  const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
  const input = { request_id: "small", ok: true, value: { exitCode: 3, output: "hello" }, error: null }
  expect(new ChatTerminalReplyAssembler("small").accept(encoder.encode(input))).toEqual(input)
})

test("Chat terminal reply assembler reconstructs large multipart CBOR without loss", () => {
  const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
  const chunkBytes = 8 * 1024 * 1024
  const input = { request_id: "big", ok: true,
    value: { output: "x".repeat(17 * 1024 * 1024), exitCode: 2 }, error: null }
  const encoded = encoder.encode(input)
  const assembler = new ChatTerminalReplyAssembler("big")
  let complete: unknown
  for (let offset = 0, index = 0; offset < encoded.length; ++index) {
    const chunk = encoded.subarray(offset, offset + chunkBytes)
    const last = offset + chunk.length === encoded.length
    complete = assembler.accept(encoder.encode({ terminal_reply_chunk: 1, request_id: "big",
      index, total_bytes: encoded.length, final: last, bytes: chunk }))
    if (!last) expect(complete).toBeUndefined()
    offset += chunk.length
  }
  expect(complete).toEqual(input)
})

test("Chat terminal reply assembler rejects changed identity, offsets and truncated completion", () => {
  const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
  const chunkBytes = 8 * 1024 * 1024
  const data = new Uint8Array(chunkBytes)
  const frame = (overrides: Record<string, unknown>) => encoder.encode({
    terminal_reply_chunk: 1, request_id: "expected", index: 0,
    total_bytes: chunkBytes + 3, final: false, bytes: data, ...overrides,
  })
  expect(() => new ChatTerminalReplyAssembler("expected").accept(frame({ request_id: "other" }))).toThrow()
  expect(() => new ChatTerminalReplyAssembler("expected").accept(frame({ index: 1 }))).toThrow()
  const assembler = new ChatTerminalReplyAssembler("expected")
  expect(assembler.accept(frame({}))).toBeUndefined()
  expect(() => assembler.accept(frame({ index: 1, final: true,
    bytes: new Uint8Array(2) }))).toThrow()
  expect(() => new ChatTerminalReplyAssembler("expected").accept(frame({ total_bytes: 0 }))).toThrow()
})

type Frame = { conversationId: string; terminalId: string; kind: "output" | "completed"; bytesBase64: string }
function fixture() {
  const queues = new Map<string, { acked: number; frames: Frame[] }>()
  const listeners = new Set<(id: string) => void>()
  const acknowledged: { id: string; through: number }[] = []
  const inbox = {
    subscribe(fn: (id: string) => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    async readBatch(id: string) {
      const q = queues.get(id) ?? { acked: 0, frames: [] }
      return { streamId: "stream-native", after: q.acked, through: q.acked + q.frames.length,
        frames: [...q.frames] }
    },
    async ack(id: string, through: number) {
      const q = queues.get(id)!
      if (through < q.acked || through > q.acked + q.frames.length) throw Error("Invalid ACK")
      q.frames.splice(0, through - q.acked)
      q.acked = through
      acknowledged.push({ id, through })
    },
  }
  return { inbox, acknowledged, push(id: string, data: string) {
    const q = queues.get(id) ?? { acked: 0, frames: [] }
    q.frames.push({ conversationId: id, terminalId: "term-native", kind: "output",
      bytesBase64: Buffer.from(data).toString("base64") })
    queues.set(id, q)
    for (const listener of listeners) listener(id)
  } }
}
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test("Chat terminal delta pump preserves original frames and ACKs only after successful presentation", async () => {
  const f = fixture(), entered = deferred(), permit = deferred()
  const projected: unknown[] = [], errors: unknown[] = []
  const pump = createChatTerminalDeltaPump({
    inbox: f.inbox,
    async present(id, batch) {
      projected.push({ id, batch })
      entered.resolve()
      await permit.promise
      return true
    },
    report(cause) { errors.push(cause) },
  })
  try {
    f.push("chat_01", "native bytes")
    await entered.promise
    expect(f.acknowledged).toEqual([])
    permit.resolve()
    await pump.drain("chat_01")
    expect(f.acknowledged).toEqual([{ id: "chat_01", through: 1 }])
    expect((projected[0] as { batch: { frames: Frame[] } }).batch.frames[0]?.bytesBase64)
      .toBe(Buffer.from("native bytes").toString("base64"))
    expect(errors).toEqual([])
  } finally { permit.resolve(); await pump.close() }
})

test("failed Chat presentation poisons only its conversation; no ACK on failure or shutdown drain", async () => {
  const f = fixture(), errors: unknown[] = []
  const failure = { source: "chat_workspace", operation: "presentation_terminal",
    type: "state_error", message: "presentation failed", data: [], causes: [] }
  const pump = createChatTerminalDeltaPump({
    inbox: f.inbox,
    async present(id) { if (id === "failed") throw failure; return true },
    report(cause) { errors.push(cause) },
  })
  try {
    f.push("failed", "retain")
    await expect(pump.drain("failed")).rejects.toEqual(failure)
    expect(f.acknowledged).toEqual([])
    expect(errors).toEqual([failure])
    f.push("healthy", "deliver")
    await pump.drain("healthy")
    expect(f.acknowledged).toEqual([{ id: "healthy", through: 1 }])
  } finally {
    await expect(pump.close()).rejects.toEqual(failure)
  }
})

test("Chat inbox close preserves an in-flight successful projection and native ACK", async () => {
  const f = fixture(), entered = deferred(), finish = deferred()
  const pump = createChatTerminalDeltaPump({
    inbox: f.inbox,
    async present() { entered.resolve(); await finish.promise; return true },
    report(cause) { throw cause },
  })
  f.push("closing", "last frame")
  await entered.promise
  const closing = pump.close()
  expect(f.acknowledged).toEqual([])
  finish.resolve()
  await closing
  expect(f.acknowledged).toEqual([{ id: "closing", through: 1 }])
})

test("shutdown drain joins a late native delta before confirming its ACK", async () => {
  const f = fixture(), presented: string[] = []
  const pump = createChatTerminalDeltaPump({
    inbox: f.inbox,
    async present(_id, batch) {
      presented.push(...batch.frames.map(frame => Buffer.from(frame.bytesBase64, "base64").toString()))
      return true
    },
    report(cause) { throw cause },
  })
  try {
    const pending = pump.drain("late")
    await new Promise<void>(done => setTimeout(done, 5))
    f.push("late", "final native frame")
    await pending
    expect(presented).toEqual(["final native frame"])
    expect(f.acknowledged).toEqual([{ id: "late", through: 1 }])
  } finally { await pump.close() }
})

test("Chat terminal command forwards unchanged native CBOR plan and local delta route", async () => {
  const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
  const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
  let sent: Record<string, unknown> | undefined, closed = false
  const plan = { operation: "terminal_shutdown" } as const
  const value = await runChatTerminalCommand({
    conversationId: "c_1", repositoryPath: "C:/repo", conversationDirectory: "C:/chat/c_1",
    executable: "C:/native.exe", runtimePath: "C:/runtime.toml",
    network: "none", hostLoopback: false,
    delta: { endpoint: "chat-local-endpoint", address: "chat.local.delta" }, plan,
    async connect() {
      return {
        async register() { return "reply-handle" },
        async send(_address, bytes) { sent = decoder.decode(bytes); return "receipt" },
        async receive() { return { kind: "data", status: "",
          payload: encoder.encode({ request_id: sent!.request_id, ok: true, value: { stopped: true }, error: null }) } },
        close() { closed = true },
      }
    },
  })
  expect(value).toEqual({ stopped: true })
  expect(sent).toMatchObject({ version: 1, owner_id: "c_1", conversation_id: "c_1",
    conversation_db_path: "C:/chat/c_1",
    terminal_delta_endpoint: "chat-local-endpoint", terminal_delta_address: "chat.local.delta",
    network: "none", host_loopback: false, plan })
  expect(closed).toBe(true)
})
