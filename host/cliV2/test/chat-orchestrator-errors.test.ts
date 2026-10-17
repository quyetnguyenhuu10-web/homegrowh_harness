import { expect, test } from "bun:test"

import { createChatRenderBuffer } from "../../../plugins/tui/src/index.js"
import type { DatabaseApi } from "../src/lib/database-api.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import { createChatOrchestrator } from "../src/package/chat-orchestrator.js"
import type { runSessionModel, SessionEvent } from "../src/package/session-runner.js"
import type { RuntimeEvent } from "../src/runtime.js"

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for Host CLI event")
    await Bun.sleep(5)
  }
}

function fixtures(runSession: typeof runSessionModel,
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
    materializeNormalizedHistory: async () => ({ row_position: row, message_count: 0 }),
    readNormalizedHistory: async () => ({ messages: [] }),
    readProtocolHistory: async () => ({ input: [] }),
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
    sessionConfig: { build: async () => ({
      model: { url: "https://api.openai.com/v1/responses" },
      protocol: { include_thinking_in_history: true },
    } as never) },
    runSession,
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

for (const outcome of ["cancel_finished", "cancel_failed"] as const) {
  test(`/cancel bypasses the busy Send queue and persists ${outcome} in one durable tool row`, async () => {
    let started = false
    let cancelled = false
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const native = {
      source: "sandbox", operation: "release_access", type: "system_error",
      message: "Access is denied.", data: [{ code: 5 }], causes: [],
    }
    let sink!: Parameters<typeof runSessionModel>[1]
    const fixture = fixtures(async (_config, buffer, expose) => {
      sink = buffer
      expose?.({ cancel: async () => {
        cancelled = true
        buffer.push({ ...sessionEvent("cancel_started", { command_id: 9 }), source: "sessions_v2" })
      } })
      buffer.push(sessionEvent("data", { phase: "request",
        response: "reasoning",
        raw: JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] }) }))
      started = true
      await gate
    })
    fixture.send()
    try {
      await until(() => started)
      fixture.orchestrator.inputBuffer.push({ type: "send", id: "cancel", text: " /cancel ", items: {} })
      await until(() => cancelled)
      await until(() => fixture.events.some((e) => e.type === "cancel_started"))
      expect(fixture.orchestrator.activityBuffer.value()).toBe("Đang đóng phiên")
      const running = fixture.renderBuffer.snapshot().find((item) => item.type === "tool" && item.name === "cancel")
      expect(running).toMatchObject({ payload: { status: "running" } })
      sink.push(sessionEvent("data", { phase: "request",
        response: "tool",
        raw: JSON.stringify({ choices: [{ delta: { tool_calls: [{}] } }] }) }))
      await Bun.sleep(10)
      expect(fixture.orchestrator.activityBuffer.value()).toBe("Đang đóng phiên")
      expect(fixture.events.some((e) => e.type === "cancel_finished")).toBe(false)
      sink.push(sessionEvent("failed", { error: {
        source: "provider", operation: "request", type: "cancelled",
        message: "Request cancellation was requested", data: [], causes: [],
      } }, 4))
      sink.push({ ...sessionEvent(outcome, {
        command_id: 9, ...(outcome === "cancel_failed" ? { error: native } : {}),
      }, outcome === "cancel_failed" ? 4 : 2), source: "sessions_v2" })
      await until(() => fixture.events.some((e) => e.type === outcome))
      await until(() => fixture.renderBuffer.snapshot().some((item) => item.type === "tool"
        && item.name === "cancel" && item.payload.status !== "running"))
      const rows = fixture.renderBuffer.snapshot().filter((item) => item.type === "tool" && item.name === "cancel")
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(running!.id)
      expect(rows[0]).toMatchObject({ payload: { status: outcome === "cancel_finished" ? "completed" : "failed" } })
      await until(() => fixture.orchestrator.activityBuffer.value() === "")
      expect(fixture.events.filter((e) => e.type === "user_message")).toHaveLength(1)
      if (outcome === "cancel_failed") {
        expect(fixture.events.find((e) => e.type === outcome)!.error).toEqual(native)
        expect(fixture.notices.some((notice) => notice.raw.includes('"code": 5'))).toBe(true)
      } else {
        expect(fixture.notices).toEqual([])
      }
      finish()
      await Bun.sleep(15)
      expect(fixture.orchestrator.activityBuffer.value()).toBe("")
    } finally {
      finish()
    }
  })
}

test("sending during an active Session reuses /cancel and starts queued messages only after closure", async () => {
  let runs = 0
  let cancelCalls = 0
  let finishCancel!: () => void
  const cancelGate = new Promise<void>((resolve) => { finishCancel = resolve })
  let finishFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { finishFirst = resolve })
  const fixture = fixtures(async (_config, buffer, expose) => {
    runs++
    if (runs !== 1) return
    expose?.({ cancel: async () => {
      cancelCalls++
      buffer.push({ ...sessionEvent("cancel_started", { command_id: 19 }), source: "sessions_v2" })
      await cancelGate
      buffer.push({ ...sessionEvent("cancel_finished", { command_id: 19 }), source: "sessions_v2" })
      finishFirst()
    } })
    await firstGate
  })
  const activities: string[] = []
  fixture.orchestrator.activityBuffer.subscribe((activity) => activities.push(activity))
  fixture.send()
  try {
    await until(() => runs === 1)
    fixture.orchestrator.inputBuffer.push({ type: "send", id: "follow-up-1", text: "second",
      items: { model_id: "m", access: "read_only" } })
    // A further message while the same Session is closing must not send a second Cancel.
    fixture.orchestrator.inputBuffer.push({ type: "send", id: "follow-up-2", text: "third",
      items: { model_id: "m", access: "read_only" } })
    expect(fixture.orchestrator.activityBuffer.value()).toBe("Đang đóng phiên")
    await until(() => cancelCalls === 1 && fixture.events.some((event) => event.type === "cancel_started"))
    expect(runs).toBe(1)
    expect(fixture.events.filter((event) => event.type === "user_message")).toHaveLength(1)
    expect(fixture.events.some((event) => event.type === "cancel_finished")).toBe(false)

    finishCancel()
    await until(() => runs === 3 && fixture.events.filter((event) => event.type === "user_message").length === 3)
    expect(cancelCalls).toBe(1)
    expect(fixture.events.map((event) => event.type)).toEqual([
      "user_message", "cancel_started", "cancel_finished", "user_message", "user_message",
    ])
    expect(activities).toContain("Đang đóng phiên")
    await until(() => fixture.orchestrator.activityBuffer.value() === "")
    expect(fixture.renderBuffer.snapshot().filter((item) => item.type === "tool" && item.name === "cancel"))
      .toMatchObject([{ payload: { status: "completed" } }])
    expect(fixture.notices).toEqual([])
  } finally {
    finishCancel()
    finishFirst()
  }
})

test("/cancel without an active Session persists a failed Cancel, not a user message or a new run", async () => {
  let runs = 0
  const fixture = fixtures(async () => { runs++ })
  const activityChanges: string[] = []
  fixture.orchestrator.activityBuffer.subscribe((value) => activityChanges.push(value))
  fixture.orchestrator.inputBuffer.push({ type: "send", id: "cancel-idle", text: "/cancel", items: {} })
  await until(() => fixture.events.some((event) => event.type === "host_failure"))
  expect(runs).toBe(0)
  expect(fixture.events.some((event) => event.type === "user_message")).toBe(false)
  expect(fixture.events[0]!.error).toMatchObject({ operation: "cancel", type: "state_error" })
  await fixture.orchestrator.restoreLatest()
  expect(fixture.renderBuffer.snapshot()).toContainEqual(expect.objectContaining({
    type: "tool", name: "cancel", payload: expect.objectContaining({ status: "failed" }),
  }))
  expect(fixture.orchestrator.activityBuffer.value()).toBe("")
  expect(activityChanges).not.toContain("Đóng thất bại: No active Session to cancel")
})

test("activity comes from native DSL response classification, including Responses events without choices", async () => {
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push(
      sessionEvent("data", {
        phase: "request", response: "reasoning",
        raw: JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "thinking" }),
      }),
      sessionEvent("data", {
        phase: "request", response: "content",
        raw: JSON.stringify({ type: "response.output_text.delta", delta: "answer" }),
      }),
      sessionEvent("data", {
        phase: "request", response: "tool",
        raw: JSON.stringify({ type: "response.output_item.done",
          item: { type: "function_call", name: "read", arguments: "{}" } }),
      }),
      // The summarization stream cannot override an active request's UI activity.
      sessionEvent("data", {
        phase: "summary", response: "content",
        raw: JSON.stringify({ type: "response.output_text.delta", delta: "summary" }),
      }),
    )
  })
  const changes: string[] = []
  fixture.orchestrator.activityBuffer.subscribe((activity) => changes.push(activity))
  fixture.send()
  await until(() => changes.includes("Đang dùng công cụ")
    && fixture.orchestrator.activityBuffer.value() === "")
  expect(changes).toEqual(["Đang suy nghĩ", "Đang trả lời", "Đang dùng công cụ", ""])
  // The status itself creates no DB rows; the existing reasoning clock and
  // Responses completed-item projection still persist their canonical data.
  expect(fixture.events.map((event) => event.type)).toEqual([
    "user_message", "reasoning_started", "reasoning_stopped", "protocol_snapshot",
  ])
})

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
    }), source: "sessions_v2" })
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

test("worker handoff failure is visible and durable before Session cleanup completes", async () => {
  let releaseCleanup!: () => void
  const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve })
  const native = {
    source: "ipc", operation: "connect", type: "system_error",
    message: "CreateFileW", data: [{ code: 2, api: "CreateFileW" }], causes: [],
  }
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push({
      ...sessionEvent("session_handoff_failed", { error: native }, 4),
      source: "host_session_worker",
    })
    await cleanup
  })
  fixture.send()
  try {
    await until(() => fixture.notices.length === 1
      && fixture.events.some((event) => event.type === "session_handoff_failed"))
    expect(fixture.events.find((event) => event.type === "session_handoff_failed")?.error).toEqual(native)
    expect(JSON.parse(fixture.notices[0]!.raw)).toEqual(native)
    // The run has not resolved: the error must not be held until cleanup.
    expect(fixture.orchestrator.activityBuffer.value()).toBe("Đang suy nghĩ")
  } finally {
    releaseCleanup()
  }
  await until(() => fixture.orchestrator.activityBuffer.value() === "")
})

test("host failure banner appears even when persisting the failure is blocked", async () => {
  let releaseWrite!: () => void
  const blockedWrite = new Promise<void>((resolve) => { releaseWrite = resolve })
  const primary = {
    source: "ipc_client", operation: "write", type: "system_error",
    message: "write EPIPE", data: [{ code: "EPIPE" }], causes: [],
  }
  const fixture = fixtures(async () => { throw primary })
  const appendEvent = fixture.database.appendEvent
  fixture.database.appendEvent = async (...args) => {
    if (args[2].type === "host_failure") await blockedWrite
    return appendEvent(...args)
  }
  fixture.send()
  try {
    await until(() => fixture.notices.length > 0)
    expect(JSON.parse(fixture.notices[0]!.raw)).toEqual(primary)
    expect(fixture.events.some((event) => event.type === "host_failure")).toBe(false)
  } finally {
    releaseWrite()
  }
  await until(() => fixture.events.some((event) => event.type === "host_failure"))
  expect(fixture.events.find((event) => event.type === "host_failure")?.error).toEqual(primary)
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
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "native request failure", data: [], causes: [],
  }
  const fixture = fixtures(async (_config, buffer) => {
    buffer.push(sessionEvent("request_finished", { error: original }, 4))
  })
  fixture.database.appendEvent = async () => { throw new Error("database writer unavailable") }
  fixture.send()
  await until(() => fixture.notices.some((notice) => notice.summary === "native request failure")
    && fixture.notices.some((notice) => notice.raw.includes("database writer unavailable")))
  const combined = JSON.parse(fixture.notices.at(-1)!.raw)
  expect(combined.message).toBe("native request failure")
  expect(JSON.stringify(combined.causes)).toContain("database writer unavailable")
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
    buffer.push({ ...sessionEvent("context_usage", { used: 53000n, limit: 64000n }), source: "sessions_v2" })
    await checkpointGate
    buffer.push(nativeDeclaration(49500))
    buffer.push({ ...sessionEvent("context_usage", { used: 51230, limit: 64000 }), source: "sessions_v2" })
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
