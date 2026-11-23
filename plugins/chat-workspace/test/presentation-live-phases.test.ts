import { expect, test } from "bun:test"
import { createServer, type ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { createWorkspacePresentationOwner } from "../../../package/chat-workspace/src/backend/presentation.public.ts"
import { createDisplayProjectionOwner } from "../../../package/chat-workspace/src/backend/display_projection.public.ts"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "../../../package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts"
import { error, object, isRenderItem } from "@hh/desktop-protocol"

const display = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const toolDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const tokenDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check() && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 8))
  if (!check()) throw Error("Timed out waiting for the production SSE projection")
}

test("e07b446 live contract: user then two tools and text, Native EOF finalizing, SQLite finished separately", async () => {
  let listener: ServerResponse | undefined
  const frames: unknown[] = []
  const received: { name: string; payload: Record<string, unknown> }[] = []
  const finished: unknown[] = []
  const server = createServer((req, res) => {
    if (req.url !== "/session-events") { res.writeHead(404).end(); return }
    listener = res
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.flushHeaders()
  })
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as {port: number}).port
  const owner = createWorkspacePresentationOwner({
    display, toolDocument, tokenDocument,
    rootEvents: async ({ after, signal }) => {
      const response = await fetch(`http://127.0.0.1:${port}/session-events`, {
        signal, headers: after ? { "Last-Event-ID": after } : {},
      })
      if (!response.body) throw Error("Missing production SSE body")
      return response.body
    },
    callRoot: async () => ({ value: true, error: null }),
    emit: (name, payload) => received.push({ name, payload }),
    onSendFinished: item => finished.push(item),
  })
  let serial = 0
  const send = (data: unknown) => {
    frames.push(data)
    listener?.write(`id: ${"a".repeat(32)}.${++serial}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const native = (sequence: number, source: string, type: string,
    data: Record<string, unknown>, references: unknown[] = []) =>
    ({ conversationId: "conversation", sendId: "send-1", event: {
      kind: "event", sequence, timestamp_ms: 1100 + sequence * 100,
      source, level: 2, type, data, references,
    } })
  try {
    await owner.start()
    await until(() => listener !== undefined)
    owner.begin({ conversationId: "conversation", sendId: "send-1",
      profile: { vendor: "openai", endpoint: "responses" } })
    send(native(1, "host_desktop", "user_message", {
      input_id: "send-1", content: "My original prompt", send_started_at_ms: 1000,
    }, [{ type: "desktop_run_id", value: "send-1" }]))
    const tool = (sequence: number, index: number, callId: string) => native(sequence,
      "sessions_v2", "tool_snapshot", { turn_id: 1, tool_index: index, ready: true,
        tool_call: { id: callId, type: "function", function: {
          name: "read", arguments: JSON.stringify({ filePath: `src/${callId}.ts` }),
        } },
      }, [{ type: "desktop_run_id", value: "send-1" }])
    send(tool(2, 0, "call-A"))
    send(tool(3, 1, "call-B"))
    send(native(4, "provider", "data", {
      phase: "request", delta_sequence: 0,
      raw: JSON.stringify({ type: "response.output_text.delta", delta: "Hello", output_index: 0 }),
    }, [{ type: "stream_id", value: "stream-1" }]))
    await until(() => received.some(value => value.name === "presentation.render"
      && value.payload.row && (value.payload.row as {type: string}).type === "reply"))
    send(native(5, "sessions_v2", "session_finished", { loop_id: "7" }))
    send({ kind: "native_eof", conversationId: "conversation", sendId: "send-1",
      sendStartedAtMs: 1000, sessionEndedAtMs: 1650, firstAiRowAtMs: 1300 })
    await until(() => received.some(value => value.name === "presentation.render"
      && (value.payload.row as {type?: string})?.type === "session_duration"))
    const updates = received.filter(value => value.name === "presentation.render")
    const rows = updates.map(value => value.payload.row as {id: string;type: string;finalized?: boolean;sendId?: string})
    expect(rows.filter(row => row.type === "user").map(row => row.id)).toEqual(["send-1"])
    expect(rows.findIndex(row => row.type === "user")).toBe(0)
    expect(rows.filter(row => row.type === "tool").length).toBeGreaterThanOrEqual(2)
    expect(rows.findIndex(row => row.type === "reply")).toBeGreaterThan(0)
    const duration = rows.find(row => row.type === "session_duration")!
    expect(duration.id).toBe('session-duration:["conversation","send-1"]')
    expect(duration.finalized).toBeUndefined()
    expect(duration.sendId).toBe("send-1")
    expect(finished).toEqual([])
    send({ kind: "send_finished", conversationId: "conversation", sendId: "send-1",
      status: "completed", throughPosition: "44" })
    await until(() => finished.length === 1)
    expect((finished[0] as {throughPosition: string}).throughPosition).toBe("44")
    expect(received.filter(value => value.name === "presentation.render"
      && (value.payload.row as {type?: string})?.type === "session_duration")).toHaveLength(1)
  } finally {
    await owner.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
})
