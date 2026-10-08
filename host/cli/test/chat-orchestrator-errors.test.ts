import { expect, test } from "bun:test"

import { createChatRenderBuffer } from "../../../plugins/tui/src/index.js"
import type { DatabaseApi } from "../src/lib/database-api.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import { createChatOrchestrator } from "../src/package/chat-orchestrator.js"
import type { SessionEvent, SessionEventBuffer } from "../src/package/session-runner.js"
import type { RuntimeEvent } from "../src/runtime.js"

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for Host CLI event")
    await Bun.sleep(5)
  }
}

function fixtures(runSession: (_config: unknown, buffer: SessionEventBuffer) => Promise<void>,
  modelSave?: () => Promise<void>) {
  let row = 0n
  const events: RuntimeEvent[] = []
  const notices: Array<{ summary: string; raw: string }> = []
  const renderBuffer = createChatRenderBuffer()
  renderBuffer.subscribe((change) => {
    if (change.type === "error_banner") notices.push(change.item)
  })
  const append = async (event: RuntimeEvent) => {
    event.row_position = ++row
    events.push(event)
    return { row_position: row }
  }
  const database: DatabaseApi = {
    appendUser: async (_directory, _file, event) => append(event),
    appendEvent: async (_directory, _file, event) => append(event),
    readMessageBody: async () => ({ messages: [] }),
    getSessionCurrent: async () => ({ provider: "openai", model_id: "m", messages: [] }),
    page: async (_directory, _file, before, limit = 120, after) => {
      const available = events.filter((e) =>
        (before === undefined || e.row_position! < before)
        && (after === undefined || e.row_position! > after))
      const selected = before === undefined && after === undefined
        ? available.slice(-limit)
        : available.slice(0, limit)
      return { events: selected, has_older: false, has_newer: false }
    },
  }
  const conversation = {
    currentConversation: () => ({
      conversation_id: "c", db_path: "fixture", db_file: "conversation.db",
      repository: { path: "D:/repo", access: "read_only" as const,
        filesystem_access: "read_only" as const, network_access: "none" as const },
    }),
    setAccess: async () => {},
    acquireAccessPending: async () => { throw new Error("not needed") },
    completePendingAccess: async () => { throw new Error("not needed") },
    setErrorHandler: () => {},
  } satisfies ConversationApi

  const caught: unknown[] = []
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo", conversation, database,
    modelApi: { setActiveModel: modelSave ?? (async () => {}) },
    models: [{ provider: "openai", model_id: "m", name: "m",
      credential_signature: "signature", context_limit: 64000 }],
    activeModelId: "m",
    accessOptions: [{ id: "read_only", filesystem_access: "read_only",
      network_access: "none", description: "read only" }],
    renderBuffer,
    sessionConfig: { build: async () => ({} as never) },
    runSession: runSession as never,
    onError: (cause) => caught.push(cause),
  })
  let seq = 1
  const send = () => orchestrator.inputBuffer.push({
    type: "send", id: `msg-${seq++}`, text: "hello",
    items: { model_id: "m", access: "read_only" },
  })
  return { database, events, notices, caught, renderBuffer, orchestrator, send }
}

function sessionEvent(type: string, data: unknown, level = 2): SessionEvent {
  return { source: "provider", type, data, level, sequence: 2,
    timestamp_ms: Date.now(), references: [{ type: "stream_id", value: "stream" }] }
}

test("non-error-named session events, raw SSE errors, and tool errors are stored and shown live", async () => {
  const native = {
    source: "provider", operation: "request", type: "dependency_error",
    message: "Native provider failed", data: [{ status_code: 429 }], causes: [{
      source: "http", operation: "request", type: "http_error",
      message: "rate limit", data: [], causes: [],
    }],
  }
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push(sessionEvent("finished", { error: native }))
    buffer.push(sessionEvent("data", { phase: "request",
      raw: JSON.stringify({ error: { code: 502, message: "upstream failed" } }) }))
    buffer.push({ ...sessionEvent("tool_result", {
      call_id: "c1",
      result: { role: "tool", content: JSON.stringify({
        results: [{ ok: false, error: { message: "missing file", path: "/tmp/no" } }],
      }) },
    }), source: "sessions" })
    buffer.push(sessionEvent("request_finished", { phase: "request" }, 4))
  })
  fixture.send()
  await until(() => fixture.events.length >= 5 && fixture.notices.length === 4)
  expect(fixture.caught).toEqual([])
  expect(fixture.events.filter((e) => e.error !== undefined).map((e) => e.type))
    .toEqual(["finished", "data", "tool_result", "request_finished"])
  expect(fixture.events[1]!.error).toBe(native)
  expect(fixture.events[1]!.data).toEqual({ error: native })
  expect(fixture.events[1]!.error).toMatchObject({ causes: [{ message: "rate limit" }] })
  expect(fixture.notices[0]!.summary).toBe("Native provider failed")
  expect(JSON.parse(fixture.notices[0]!.raw)).toEqual(native)
  expect(fixture.notices[1]!.summary).toBe("upstream failed")
  expect(fixture.notices[2]!.summary).toBe("missing file")
  expect(fixture.notices[3]!.raw).toContain("event_failure")

  // A failed event does not poison the next user Send or the transcript.
  fixture.send()
  await until(() => fixture.events.filter((e) => e.type === "user_message").length === 2)
  expect(fixture.renderBuffer.snapshot().filter((entry) => entry.type === "user")).toHaveLength(2)
})

test("pre-session exceptions persist a canonical error and do not stop the next Send", async () => {
  let attempts = 0
  const fixture = fixtures(async () => {},
    async () => {
      if (++attempts === 1) throw new Error("cannot save model settings")
    })
  fixture.send()
  await until(() => fixture.notices.length > 0 && fixture.caught.length > 0)
  const saved = fixture.events.find((e) => e.type === "host_failure")
  expect(saved).toBeDefined()
  expect(saved!.error).toMatchObject({
    source: "host_cli", operation: "send", type: "exception",
    message: "cannot save model settings", data: expect.any(Array), causes: [],
  })
  expect((saved!.data as { error: unknown }).error).toEqual(saved!.error)
  expect(fixture.notices[0]!.raw).toContain("cannot save model settings")
  expect(fixture.orchestrator.activityBuffer.value()).toBe("")

  fixture.send()
  await until(() => fixture.events.some((e) => e.type === "user_message"))
  expect(attempts).toBe(2)
  expect(fixture.caught).toHaveLength(1)
})

test("paging errors are stored and delivered to the banner rather than stderr", async () => {
  const fixture = fixtures(async () => {})
  fixture.send()
  await until(() => fixture.renderBuffer.snapshot().some((item) => item.type === "user"))
  fixture.database.page = async () => { throw new Error("database paging is unavailable") }
  fixture.orchestrator.requestBuffer.push({ type: "page", direction: "older", requestId: 1 })

  await until(() => fixture.events.some((item) => item.type === "host_failure"))
  const saved = fixture.events.find((item) => item.type === "host_failure")!
  expect(saved.error).toMatchObject({
    source: "host_cli", operation: "page_request",
    message: "database paging is unavailable",
  })
  expect(fixture.notices.some((notice) => notice.summary === "database paging is unavailable")).toBe(true)
})

test("when DB append fails, the original session failure still reaches the banner", async () => {
  const original = {
    source: "sessions", operation: "request", type: "dependency_error",
    message: "native request failure", data: [], causes: [],
  }
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push(sessionEvent("request_finished", { error: original }, 4))
  })
  fixture.database.appendEvent = async () => { throw new Error("database writer unavailable") }
  fixture.send()
  await until(() => fixture.notices.some((notice) => notice.summary === "native request failure")
    && fixture.notices.some((notice) => notice.summary === "database writer unavailable"))
  expect(fixture.orchestrator.activityBuffer.value()).toBe("")
  expect(fixture.caught).toHaveLength(1)
})

test("context follows each native declare_request and later Session checkpoints, not status polling", async () => {
  let continueAfterFirstDeclare!: () => void
  const firstGate = new Promise<void>((resolve) => { continueAfterFirstDeclare = resolve })
  let continueAfterCheckpoint!: () => void
  const checkpointGate = new Promise<void>((resolve) => { continueAfterCheckpoint = resolve })
  const nativeDeclaration = (contextUsage: number | bigint) => ({
    ...sessionEvent("command_finished", {
      command_id: 2n, command: "declare_request", state: "request",
      result: { context_usage: contextUsage, context_limit: 64000n, compact: contextUsage > 50000n },
    }),
    source: "session_runtime",
  })
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push(nativeDeclaration(49029n))
    await firstGate
    // request_status reports usage, but must not override the declared baseline.
    buffer.push({
      ...sessionEvent("command_finished", {
        command_id: 3n, command: "request_status", state: "streaming",
        result: { context_usage: 88888n, context_limit: 64000n },
      }),
      source: "session_runtime",
    })
    buffer.push({ ...sessionEvent("context_usage", { used: 53000n, limit: 64000n }), source: "sessions" })
    await checkpointGate
    buffer.push(nativeDeclaration(49500))
    buffer.push({ ...sessionEvent("context_usage", { used: 51230, limit: 64000 }), source: "sessions" })
  })
  const seen: Array<number | null> = []
  fixture.orchestrator.contextUsageBuffer.subscribe((value) => seen.push(value.used))
  expect(fixture.orchestrator.contextUsageBuffer.value()).toEqual({ used: null, limit: 64000 })

  fixture.send()
  await until(() => fixture.orchestrator.contextUsageBuffer.value().used === 49029)
  expect(fixture.events.map((event) => event.type)).toEqual(["user_message"])
  continueAfterFirstDeclare()
  await until(() => fixture.orchestrator.contextUsageBuffer.value().used === 53000)
  continueAfterCheckpoint()
  await until(() => fixture.orchestrator.contextUsageBuffer.value().used === 51230)
  expect(seen).toEqual([49029, 53000, 49500, 51230])
  expect(fixture.caught).toEqual([])
})

test("new Send resets old Session usage only when it starts, until the new declaration arrives", async () => {
  let completeFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { completeFirst = resolve })
  let declareSecond!: () => void
  const secondGate = new Promise<void>((resolve) => { declareSecond = resolve })
  let calls = 0
  const fixture = fixtures(async (_config, buffer) => {
    if (++calls === 1) {
      buffer.push({
        ...sessionEvent("command_finished", {
          command: "declare_request", result: { context_usage: 53000n },
        }),
        source: "session_runtime",
      })
      await firstGate
      return
    }
    await secondGate
    buffer.push({
      ...sessionEvent("command_finished", {
        command: "declare_request", result: { context_usage: 49029n },
      }),
      source: "session_runtime",
    })
  })
  const seen: Array<number | null> = []
  fixture.orchestrator.contextUsageBuffer.subscribe((usage) => seen.push(usage.used))
  fixture.send()
  await until(() => fixture.orchestrator.contextUsageBuffer.value().used === 53000)

  fixture.send()
  // A queued Send must not erase the checkpoint of the still-running Session.
  expect(fixture.orchestrator.contextUsageBuffer.value().used).toBe(53000)
  completeFirst()
  await until(() => calls === 2)
  expect(fixture.orchestrator.contextUsageBuffer.value().used).toBeNull()
  declareSecond()
  await until(() => fixture.orchestrator.contextUsageBuffer.value().used === 49029)
  expect(seen).toEqual([53000, null, 49029])
  expect(fixture.caught).toEqual([])
})
