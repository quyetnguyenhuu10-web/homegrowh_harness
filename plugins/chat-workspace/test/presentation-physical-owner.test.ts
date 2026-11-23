import { expect, test } from "bun:test"
import { createServer, type ServerResponse } from "node:http"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkspacePresentationOwner } from
  "../../../package/chat-workspace/src/backend/presentation.public.ts"
import { createDisplayProjectionOwner } from
  "../../../package/chat-workspace/src/backend/display_projection.public.ts"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from
  "../../../package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts"
import { error, object, isRenderItem } from "@hh/desktop-protocol"

const display = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const toolDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const tokenDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))

const event = (sequence: number, source: string, type: string, data: unknown,
  references: { type: string; value: string }[] = []) => ({
  kind: "event", sequence, timestamp_ms: sequence + 1000, source, level: 2, type, data,
  references,
})
const snapshot = event(1, "sessions_v2", "tool_snapshot", {
  turn_id: 9, tool_index: 0, ready: true,
  tool_call: { id: "call-1", type: "function",
    function: { name: "read", arguments: JSON.stringify({ filePath: "src/a.ts" }) } },
})
const result = event(3, "sessions_v2", "tool_result", {
  call_id: "call-1",
  result: { role: "tool", tool_call_id: "call-1",
    content: JSON.stringify({ results: [{ ok: true, value: { output: "exact" }, error: null }] }) },
})

const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms))
async function until(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await delay(10)
  if (!predicate()) throw Error("Timed out waiting for the SSE lifecycle transition")
}
async function within<T>(promise: Promise<T>, timeoutMs = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_done, fail) => {
      timer = setTimeout(() => fail(Error("Presentation teardown blocked")), timeoutMs)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

async function fixture(_unusedManaged = true) {
  const root = await mkdtemp(join(tmpdir(), "hh-workspace-presentation-"))
  await mkdir(join(root, "conversation"))
  const rows: { conversationId: string; sendId: string; row: Record<string, unknown>; initial: boolean }[] = []
  const database: { name: string; input: Record<string, unknown> }[] = []
  const errors: unknown[] = []
  const completions: { conversationId: string; sendId: string }[] = []
  const toolRequests: unknown[] = []
  let subscribed: ServerResponse | undefined
  let transportSequence = 0
  let subscriptions = 0
  const transportEpoch = "a".repeat(32)
  const frames: { id: string; data: string }[] = []
  const server = createServer((req, res) => {
    if (req.url !== "/session-events"
      || req.headers["x-hh-gateway-owner"] !== undefined) {
      res.writeHead(403).end()
      return
    }
    const last = req.headers["last-event-id"]
    const position = last === undefined ? 0 : frames.findIndex(frame => frame.id === last) + 1
    if (last !== undefined && position === 0) {
      res.writeHead(409, { "x-hh-session-stream-state": "gap" }).end()
      return
    }
    subscribed = res
    subscriptions++
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
    res.flushHeaders()
    for (const frame of frames.slice(position)) res.write(frame.data)
    res.once("close", () => { if (subscribed === res) subscribed = undefined })
  })
  await new Promise<void>((done, reject) => server.listen(0, "127.0.0.1", done)
    .once("error", reject))
  const port = (server.address() as { port: number }).port
  const presentation = createWorkspacePresentationOwner({
    databaseRoot: root,
    display,
    toolDocument,
    tokenDocument,
    callRoot: async (op, args) => {
      expect(op).toBe("root.database.invoke")
      database.push({ name: args.name as string, input: args.input as Record<string, unknown> })
      return { value: true, error: null }
    },
    emit: (name, payload) => {
      if (name === "presentation.render") rows.push(payload as typeof rows[number])
      else if (name === "workspace_error") errors.push(payload)
    },
    onSendFinished: value => completions.push(value),
    onToolRequest: value => toolRequests.push(value),
  })
  const sendEnvelope = (envelope: unknown) => {
    const id = `${transportEpoch}.${++transportSequence}`
    const data = `id: ${id}\ndata: ${JSON.stringify(envelope)}\n\n`
    frames.push({ id, data })
    if (subscribed && !subscribed.destroyed && !subscribed.writableEnded)
      subscribed.write(data)
  }
  const send = (item: ReturnType<typeof event>) => {
    sendEnvelope({ conversationId: "conversation", sendId: "send-1", event: item })
  }
  const sendFinished = (conversationId = "conversation", sendId = "send-1") =>
    sendEnvelope({ kind: "send_finished", conversationId, sendId, status: "completed" })
  const duplicateLast = () => {
    const last = frames.at(-1)
    if (!last) throw Error("SSE has no prior frame")
    subscribed?.write(last.data)
  }
  const sendGap = (envelope: unknown) => {
    transportSequence++
    sendEnvelope(envelope)
  }
  const disconnect = () => {
    if (!subscribed) throw Error("SSE has not been subscribed")
    subscribed.end()
  }
  const drop = () => {
    if (!subscribed) throw Error("SSE has not been subscribed")
    subscribed.destroy()
  }
  return { root, rows, database, errors, completions, toolRequests, send, sendEnvelope,
    sendFinished, duplicateLast, sendGap, disconnect, drop, presentation,
    subscriptions: () => subscriptions,
    url: `http://127.0.0.1:${port}/`,
    async close() {
      await presentation.close()
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
      await rm(root, { recursive: true, force: true })
    } }
}

test("Root tool_request SSE stays outside EventPort and delivers exactly one original request", async () => {
  const owner = await fixture()
  try {
    await owner.presentation.start({ rootUrl: owner.url })
    const args = { conversationId: "conversation", sendId: "send-1",
      turnId: "42", toolIndex: "0", toolCallId: "call-1",
      packet: { version: 1, id: "tool.reply.42.1", operation: "execute",
        turn_id: "42", tool_index: "0", lane: "ordinary",
        call: { id: "call-1", function: { name: "Read", arguments: "{}" } } } }
    const request = { kind: "tool_request", requestId: "550e8400-e29b-41d4-a716-446655440000",
      conversationId: "conversation", sendId: "send-1",
      operation: "executor.tool_dispatch", args }
    owner.sendEnvelope(request)
    await until(() => owner.toolRequests.length === 1)
    expect(owner.toolRequests[0]).toEqual(request)
    owner.duplicateLast()
    await delay(40)
    expect(owner.toolRequests.length).toBe(1)
    expect(owner.rows.length).toBe(0)
    expect(owner.database.length).toBe(0)
    expect(owner.completions.length).toBe(0)
  } finally { await owner.close() }
})

test("Workspace SSE keeps original native result and drains by Send before durable checkpoint", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, send, rows, database } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    send(snapshot)
    const rawProvider = event(2, "provider", "data", {
      phase: "request", delta_sequence: 0,
      raw: JSON.stringify({ type: "response.output_text.delta", delta: "Xin chào", output_index: 0 }),
    }, [{ type: "stream_id", value: "native-stream" }])
    send(rawProvider)
    const finished = presentation.finish({ conversationId: "conversation",
      sendId: "send-1", through: 3 })
    let drained = false
    void finished.then(() => { drained = true })
    await new Promise(done => setTimeout(done, 5))
    expect(drained).toBe(false)
    send(result)
    const textRows = await finished
    expect(textRows).toHaveLength(1)
    expect(textRows[0]).toMatchObject({ type: "reply", content: "Xin chào" })
    const exactId = "text-" + createHash("sha256")
      .update(JSON.stringify(["conversation", "send-1", "native-stream", "content"]))
      .digest("hex")
    expect(textRows[0].id).toBe(exactId)
    expect(rows.some(item => item.initial && item.row.type === "tool")).toBe(true)
    expect(rows.some(item => item.row.type === "tool" && (item.row.lifecycle as {status: string}).status === "completed")).toBe(true)
    expect(rows.some(item => item.sendId === "send-1" && item.row.type === "reply")).toBe(true)
    await presentation.checkpoint({ conversationId: "conversation", sendId: "send-1",
      through: 3, flush: false })
    await presentation.flush({ conversationId: "conversation", sendId: "send-1" })
    const writes = database.filter(item => item.name === "stage_session_delivery_chunk")
    expect(writes.length).toBeGreaterThan(0)
    const deliveries = writes.flatMap(item => item.input.deliveries as { event: ReturnType<typeof event> }[])
    expect(deliveries.map(item => [item.event.source, item.event.type])).toEqual([
      ["sessions_v2", "tool_snapshot"], ["sessions_v2", "tool_result"],
    ])
    expect(deliveries[1].event.data).toEqual(result.data)
    expect(deliveries[1].event.references).toContainEqual({
      type: "desktop_run_id", value: "send-1",
    })
    expect(testOwner.errors).toEqual([])
  } finally { await testOwner.close() }
})

test("standalone Root without owner bearer establishes the original SSE stream", async () => {
  const testOwner = await fixture(false)
  try {
    expect(await testOwner.presentation.start({ rootUrl: testOwner.url })).toBe(true)
  } finally { await testOwner.close() }
})

test("send_finished follows accepted EventPort frames and never enters native delivery", async () => {
  const owner = await fixture()
  try {
    await owner.presentation.start({ rootUrl: owner.url })
    owner.presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    owner.send(event(1, "sessions_v2", "model_response_started", { turn_id: 1 }))
    owner.sendFinished()
    await until(() => owner.completions.length === 1)
    expect(owner.completions).toEqual([{ conversationId: "conversation", sendId: "send-1" }])
    await owner.presentation.checkpoint({ conversationId: "conversation",
      sendId: "send-1", through: 1 })
    await owner.presentation.flushOwner({ conversationId: "conversation" })
    const written = owner.database.find(item => item.name === "stage_session_delivery_chunk")
    expect((written?.input.deliveries as unknown[]).length).toBe(1)
    owner.duplicateLast()
    owner.sendFinished()
    await delay(30)
    expect(owner.completions).toHaveLength(1)
    expect(owner.errors).toEqual([])
  } finally { await owner.close() }
})

test("send_finished replays once from Last-Event-ID after a broken SSE connection", async () => {
  const owner = await fixture()
  try {
    await owner.presentation.start({ rootUrl: owner.url })
    owner.send(event(1, "sessions_v2", "model_response_started", {}))
    await owner.presentation.checkpoint({ conversationId: "conversation",
      sendId: "send-1", through: 1 })
    owner.disconnect()
    owner.sendFinished()
    await until(() => owner.completions.length === 1)
    expect(owner.subscriptions()).toBe(2)
    expect(owner.completions).toEqual([{ conversationId: "conversation", sendId: "send-1" }])
    expect(owner.errors).toEqual([])
  } finally { await owner.close() }
})

test("an invalid or missing-cursor terminal marker fails the stream without firing completion", async () => {
  const owner = await fixture()
  try {
    await owner.presentation.start({ rootUrl: owner.url })
    owner.sendGap({ kind: "send_finished", conversationId: "conversation",
      sendId: "send-1", status: "completed" })
    await until(() => owner.errors.length === 1)
    expect(owner.completions).toEqual([])
    expect(owner.errors[0]).toMatchObject({
      source: "chat_workspace", operation: "presentation_stream",
      type: "protocol_error", message: "Root Session event stream has a missing frame",
    })
  } finally { await owner.close() }
  const malformed = await fixture()
  try {
    await malformed.presentation.start({ rootUrl: malformed.url })
    malformed.sendEnvelope({ kind: "send_finished", conversationId: "conversation",
      sendId: "send-1", status: "pending" })
    await until(() => malformed.errors.length === 1)
    expect(malformed.completions).toEqual([])
    expect(malformed.errors[0]).toMatchObject({
      source: "chat_workspace", operation: "presentation_stream",
      type: "protocol_error", message: "Malformed Send completion envelope",
    })
  } finally { await malformed.close() }
})

test("remote SSE EOF while idle reconnects and preserves the original subscription", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, errors, disconnect } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    await delay(60)
    expect(errors).toEqual([])
    disconnect()
    await until(() => testOwner.subscriptions() === 2)
    expect(errors).toEqual([])
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    await within(presentation.close())
    expect(errors).toHaveLength(0)
  } finally { await testOwner.close() }
})

test("remote SSE EOF during an active Send replays the missing-through prefix", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, errors, database, disconnect, send } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    send(event(1, "sessions_v2", "model_response_started", { turn_id: 1 }))
    // A transcript finish is not a durable dispatcher checkpoint. The one
    // native proof stays in the active queue until its own prefix flush.
    await presentation.finish({ conversationId: "conversation", sendId: "send-1", through: 1 })
    const pending = presentation.checkpoint({ conversationId: "conversation",
      sendId: "send-1", through: 2 })
    disconnect()
    send(event(2, "sessions_v2", "model_response_completed", { turn_id: 1 }))
    await within(pending)
    await until(() => testOwner.subscriptions() === 2)
    expect(errors).toEqual([])
    expect(database.filter(item => item.name === "stage_session_delivery_chunk")).toHaveLength(1)
    await presentation.flushOwner({ conversationId: "conversation" })
    const written = database.find(item => item.name === "stage_session_delivery_chunk")
    expect(written?.input.deliveries).toMatchObject([
      { event: { type: "model_response_started", source: "sessions_v2" } },
      { event: { type: "model_response_completed", source: "sessions_v2" } },
    ])
    expect((written?.input.deliveries as unknown[]).length).toBe(2)
    expect(errors).toHaveLength(0)
  } finally { await testOwner.close() }
})

test("hard reset of the SSE socket resumes outstanding barriers from Last-Event-ID", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, errors, drop, send } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    const pending = presentation.checkpoint({ conversationId: "conversation",
      sendId: "send-1", through: 1 })
    drop()
    send(event(1, "sessions_v2", "model_response_started", { turn_id: 1 }))
    await within(pending)
    expect(testOwner.subscriptions()).toBe(2)
    expect(errors).toEqual([])
  } finally { await testOwner.close() }
})

test("local presentation.close aborts an idle SSE reader promptly without reporting a false stream failure", async () => {
  const testOwner = await fixture()
  try {
    await testOwner.presentation.start({ rootUrl: testOwner.url })
    await within(testOwner.presentation.close())
    await within(testOwner.presentation.close())
    expect(testOwner.errors).toEqual([])
  } finally { await testOwner.close() }
})

test("local presentation.close immediately rejects in-flight Send barriers instead of waiting 30 seconds", async () => {
  const testOwner = await fixture()
  try {
    const { presentation } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    const outstanding = presentation.finish({ conversationId: "conversation",
      sendId: "send-1", through: 3 }).catch(cause => cause as unknown)
    await within(presentation.close())
    expect(await within(outstanding)).toMatchObject({
      source: "chat_workspace", operation: "presentation_finish",
      type: "protocol_error",
      message: "Session event subscription closed before ordered events arrived",
      data: [{ conversationId: "conversation", sendId: "send-1", through: 3, received: 0 }],
      causes: [],
    })
    expect(testOwner.errors).toEqual([])
  } finally { await testOwner.close() }
})

test("flushOwner forwards the proved native prefix through the Root DB Result port", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, send, database } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    send(event(1, "sessions_v2", "model_response_started", {}))
    await presentation.finish({ conversationId: "conversation", sendId: "send-1", through: 1 })
    await presentation.flushOwner({ conversationId: "conversation" })
    const prefix = database.find(item => item.name === "append_session_delivery_prefix")
    expect(prefix).toBeDefined()
    expect(prefix?.input.deliveries).toMatchObject([{ event: {
      source: "sessions_v2", type: "model_response_started",
    } }])
  } finally { await testOwner.close() }
})

test("markFailedUserMessage awaits the original SSE through cursor before altering the pending user event", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, send, database } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    const pending = presentation.markFailedUserMessage({
      conversationId: "conversation", sendId: "send-1",
      inputId: "send-1", through: 1,
    })
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(done => setTimeout(done, 5))
    expect(settled).toBe(false)
    send(event(1, "host_desktop", "user_message", {
      input_id: "send-1", content: "Queued user input",
    }))
    expect(await pending).toBe(true)
    await presentation.checkpoint({ conversationId: "conversation", sendId: "send-1",
      through: 1, flush: false })
    await presentation.flush({ conversationId: "conversation", sendId: "send-1" })
    const delivery = database.find(item => item.name === "stage_session_delivery_chunk")
    expect(delivery).toBeDefined()
    const written = (delivery?.input.deliveries as {
      event: { data: Record<string, unknown> }
    }[])[0]!.event
    expect(written.data).toMatchObject({
      input_id: "send-1",
      user_message_failed: true,
      user_message_failure_stage: "before_request",
    })
    expect(testOwner.errors).toEqual([])
  } finally { await testOwner.close() }
})

test("Workspace terminal batch uses dispatcher native allocation and original lifecycle", async () => {
  const testOwner = await fixture()
  try {
    const { presentation, send } = testOwner
    await presentation.start({ rootUrl: testOwner.url })
    presentation.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    send(event(1, "sessions_v2", "tool_snapshot", {
      turn_id: 1, tool_index: 0, ready: true,
      tool_call: { id: "terminal-call", function: {
        name: "TerminalRun", arguments: JSON.stringify({ commands: ["echo hello"], pty: false }),
      } },
    }))
    send(event(2, "sessions_v2", "terminal_started", {
      tool_call_id: "terminal-call", terminal_id: "term-123", command_index: 0, pty: false,
    }))
    await presentation.finish({ conversationId: "conversation", sendId: "send-1", through: 2 })
    expect(presentation.ownsActiveTerminalRun({ conversationId: "conversation", sendId: "send-1",
      toolCallId: "terminal-call", terminalId: "term-123" })).toBe(true)
    expect(presentation.nativeCommands({ conversationId: "conversation", sendId: "send-1" }))
      .toContainEqual({ conversationId: "conversation", terminalId: "term-123" })
    await presentation.terminal({ conversationId: "conversation", batch: {
      streamId: "native-terminal-stream", after: 0, through: 2,
      frames: [
        { conversationId: "conversation", terminalId: "term-123", kind: "output",
          bytesBase64: Buffer.from("hello\n").toString("base64") },
        { conversationId: "conversation", terminalId: "term-123", kind: "completed", bytesBase64: "" },
      ],
    } })
    expect(testOwner.rows.some(item => item.row.type === "tool"
      && JSON.stringify(item.row.payload).includes("hello"))).toBe(true)
  } finally { await testOwner.close() }
})
