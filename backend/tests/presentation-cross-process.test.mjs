import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"
import { openSequenceJournal } from "@hh/sequence-journal"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { openBackendEventJournal } from "../src/event_journal.shared_leaf.ts"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"

const root = fileURLToPath(new URL("../..", import.meta.url))
const rootBundle = resolve(root, "backend/dist/runtime.mjs")
const workspaceBundle = resolve(root, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
const runtimePath = resolve(root, "configs/runtimev2.toml")
const protocolPath = resolve(root, "configs/model_protocol.json")
const native = parse(readFileSync(runtimePath, "utf8"))
  .runtime?.session_runtime_executable?.path
const installed = typeof native === "string" && existsSync(native)
  && existsSync(rootBundle) && existsSync(workspaceBundle) && existsSync(protocolPath)
const conversationId = "cross-process-conversation"
const sendId = "cross-process-send"
const toolCallId = "cross-process-tool-call"

function nativeEvent(sequence, source, type, data, references = []) {
  return { kind: "event", sequence, timestamp_ms: 1763800000000 + sequence,
    source, level: 2, type, references, data }
}

const snapshot = nativeEvent(1, "sessions_v2", "tool_snapshot", {
  turn_id: 9, tool_index: 0, ready: true,
  tool_call: { id: toolCallId, type: "function",
    function: { name: "read", arguments: JSON.stringify({ filePath: "src/original.ts" }) } },
}, [{ type: "native_trace", value: "snapshot-original" }])
const provider = nativeEvent(2, "provider", "data", {
  phase: "request", delta_sequence: 0, raw: JSON.stringify({
    type: "response.output_text.delta", delta: "Xin chào", output_index: 0,
  }),
}, [{ type: "stream_id", value: "cross-process-native-stream" }])
const toolResult = nativeEvent(3, "sessions_v2", "tool_result", {
  call_id: toolCallId,
  result: { role: "tool", tool_call_id: toolCallId,
    content: JSON.stringify({ results: [{ ok: true,
      value: { output: "native-actual-result", marker: "unchanged-source-data" },
      error: null }] }) },
}, [{ type: "native_trace", value: "result-original" }])

async function eventually(predicate, details, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(done => setTimeout(done, 10))
  }
  assert.fail(details)
}

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), "hh-live-presentation-process-"))
  let server
  let journal
  let rpc
  let child
  let stop
  t.after(async () => {
    stop?.()
    try {
      if (rpc) {
        try { await rpc.call("workspace.close") }
        catch { /* A terminated child cannot answer its own close request. */ }
        await rpc.close()
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill()
        await Promise.race([new Promise(done => child.once("exit", done)),
          new Promise(done => setTimeout(done, 2000))])
      }
    } finally {
      try { await server?.close() } finally {
        journal?.close()
        await rm(temporary, { recursive: true, force: true })
      }
    }
  })
  const databaseRoot = join(temporary, "root-db")
  const workspaceRoot = join(temporary, "workspace-db")
  const repository = join(temporary, "repository")
  const conversation = join(databaseRoot, conversationId)
  const workspaceConversation = join(workspaceRoot, conversationId)
  const assets = join(temporary, "assets")
  await Promise.all([
    mkdir(conversation, { recursive: true }),
    mkdir(workspaceConversation, { recursive: true }),
    mkdir(repository, { recursive: true }),
    mkdir(assets, { recursive: true }),
  ])
  await writeFile(join(assets, "index.html"), "Root HTTP ready")
  // The same migrated split-index schema used by Root's real bootstrap.
  const catalogDbPath = join(databaseRoot, "catalog.sqlite")
  const catalog = new DatabaseSync(catalogDbPath)
  try {
    catalog.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL);
      CREATE TABLE legacy_migration_receipts (id TEXT PRIMARY KEY NOT NULL, source_path TEXT NOT NULL);`)
    catalog.prepare("INSERT INTO conversations (id, title, database_file) VALUES (?, ?, ?)")
      .run(conversationId, "Cross-process Session test", "conversation.db")
  } finally { catalog.close() }
  const links = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
  try {
    links.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE repository_links (conversation_id TEXT PRIMARY KEY NOT NULL,
        repository_path TEXT NOT NULL, repository_file TEXT NOT NULL,
        model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT);`)
    links.prepare(`INSERT INTO repository_links
      (conversation_id, repository_path, repository_file, model_directory)
      VALUES (?, ?, ?, ?)`).run(conversationId, repository,
      join(workspaceConversation, "repo.json"), workspaceConversation)
  } finally { links.close() }
  await writeFile(join(workspaceConversation, "repo.json"), JSON.stringify({
    conversation_id: conversationId,
    database_file: "conversation.db",
    repository: { path: repository, access: "none", filesystem_access: "read_write",
      network_access: "none" },
  }))

  const store = createConversationStore()
  journal = openBackendEventJournal(join(temporary, "event-journal"), { openSequenceJournal })
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer, isRequest: () => false,
    normalize_error: cause => ({ source: "backend", operation: "http",
      type: "dependency_error", message: String(cause), data: [], causes: [] }),
  })
  rpc = createWorkspaceHttpRpc()
  server = await openChatWorkspaceServer(assets, async () => {
    throw Error("Native Session integration test must not use a synthetic API endpoint")
  }, undefined, undefined, undefined, undefined, journal, rpc.handle)
  const reverseDb = []
  const events = []
  stop = rpc.onEvent((name, payload) => events.push({ name, payload }))
  const ready = rpc.bootstrapRoot({
    bootstrap: { initialConversationId: conversationId },
    conversationList: async () => [{ id: conversationId, title: "Cross-process Session test",
      directory: conversation, databaseFile: "conversation.db" }],
    databaseInvoke: async (name, input, selectedId) => {
      assert.equal(selectedId, conversationId)
      assert.equal(Object.hasOwn(input, "directory"), false)
      assert.equal(Object.hasOwn(input, "file"), false)
      const trusted = { ...input, directory: conversation, file: "conversation.db",
        protocol_registry_path: protocolPath }
      reverseDb.push({ name, input: trusted })
      return store.invoke(name, trusted)
    },
  })
  let diagnostic = ""
  child = spawn(process.execPath, [workspaceBundle, "--root-url",
    new URL("/v1/workspace", server.url).href], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HH_CHAT_APP_ROOT: root,
      HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
      HH_CHAT_INITIAL_REPOSITORY: repository },
  })
  child.stderr.on("data", data => { diagnostic = (diagnostic + String(data)).slice(-10000) })
  const exited = new Promise((_, fail) => {
    child.once("error", fail)
    child.once("exit", (code, signal) =>
      fail(Error(`Workspace HTTP service exited during bootstrap (${code}, ${signal}): ${diagnostic}`)))
  })
  await Promise.race([ready, exited])
  return { server, rpc, journal, reverseDb, events,
    databaseFile: join(conversation, "conversation.db") }
}

test("real Root HTTP SSE -> separate Workspace service parses original Tool Status and Token, renders and persists through Root DB RPC", {
  skip: !installed && "Requires built Root/Workspace artifacts and installed native runtime",
  timeout: 45000,
}, async t => {
  // Verify the actual artifacts exist; the test uses the canonical Root HTTP
  // owner and the built Workspace executable, with no test-only HTTP endpoint.
  const rootCode = readFileSync(rootBundle, "utf8")
  assert.match(rootCode, /emitSessionEvent/)
  const { server, rpc, journal, reverseDb, events, databaseFile } = await fixture(t)
  assert.equal(await rpc.call("presentation.begin",
    { conversationId, sendId, profile: { vendor: "openai", endpoint: "responses" } }), true)

  for (const event of [snapshot, provider, toolResult])
    server.emitSessionEvent({ conversationId, sendId, event })
  const replies = await rpc.call("presentation.finish", { conversationId, sendId, through: 3 })
  assert.ok(Array.isArray(replies))
  assert.ok(replies.some(row => row.type === "reply" && row.content === "Xin chào"),
    "Actual token.json parser must project the provider content")
  await eventually(() => events.some(item => item.name === "presentation.render"
    && item.payload.initial === true && item.payload.row.type === "tool"
    && item.payload.row.lifecycle?.status === "running"), "Initial Tool Status row was not emitted")
  await eventually(() => events.some(item => item.name === "presentation.render"
    && item.payload.row.type === "tool" && item.payload.row.lifecycle?.status === "completed"),
  "Completed Tool Status row was not emitted")
  assert.ok(events.some(item => item.name === "presentation.render"
    && item.payload.row.type === "reply" && item.payload.row.content === "Xin chào"),
  "Token parser must publish a render row")
  assert.deepEqual(events.filter(item => item.name === "workspace_error"), [])
  assert.equal(journal.head(), "0", "Raw SessionEvent must never enter Root's UI EventJournal")

  assert.equal(await rpc.call("presentation.checkpoint", {
    conversationId, sendId, through: 3, flush: true,
  }), true)
  assert.equal(await rpc.call("presentation.flush", { conversationId, sendId }), true)
  assert.ok(reverseDb.some(item => item.name === "stage_session_delivery_chunk"),
    "Workspace must call real Root database staging through the private reverse RPC")
  assert.ok(reverseDb.some(item => item.name === "commit_session_delivery"),
    "Root must commit the original events to the physical conversation SQLite")

  assert.ok(existsSync(databaseFile), "Root SQLite conversation file must exist")
  const db = new DatabaseSync(databaseFile, { readOnly: true })
  try {
    const receipts = db.prepare("SELECT payload_json FROM event_delivery_receipts ORDER BY rowid").all()
    const originals = receipts.map(row => JSON.parse(row.payload_json))
    for (const source of [snapshot, toolResult]) {
      const saved = originals.find(item => item.source === source.source
        && item.type === source.type)
      assert.ok(saved, `Root DB missing ${source.source}/${source.type}`)
      assert.deepEqual(saved.data, source.data, "Native tool payload was changed across processes")
      assert.equal(saved.source, source.source, "Native source was changed")
      assert.equal(saved.sequence, source.sequence, "Native sequence was changed")
      assert.equal(saved.kind, source.kind)
      assert.equal(saved.level, source.level)
      assert.equal(saved.timestamp_ms, source.timestamp_ms)
      for (const reference of source.references)
        assert.ok(saved.references.some(item => item.type === reference.type
          && item.value === reference.value), "Native reference was removed")
      assert.ok(saved.references.some(ref => ref.type === "desktop_run_id"
        && ref.value === sendId), "Canonical dispatcher must stamp the original Send reference")
    }
    assert.deepEqual(db.prepare("SELECT type FROM events WHERE source='sessions_v2' ORDER BY row_position")
      .all().map(item => item.type), ["tool_snapshot", "tool_result"])
  } finally { db.close() }
})

test("native C++ timeout_tool_result crosses Root SSE and Workspace unchanged, renders failed completed tool and persists", {
  skip: !installed && "Requires built Root/Workspace artifacts and installed native runtime",
  timeout: 45000,
}, async t => {
  const { server, rpc, journal, events, reverseDb, databaseFile } = await fixture(t)
  const nativeError = {
    source: "tool_dispatcher",
    operation: "tool_result_timeout",
    type: "timeout",
    message: "Tool execution exceeded the native timeout",
    data: [{ timeout_ms: 250, tool_call_id: toolCallId }],
    causes: [],
  }
  // Exact timeout_tool_result content from
  // package/tool_dispatcher/src/native/tool/tool_call.cpp. The native return
  // owns this JSON envelope and the matching tool_call_id; no UI-shaped result.
  const timeoutContent = {
    version: 1,
    tool: null,
    call_id: toolCallId,
    results: [{ ok: false, value: null, error: nativeError }],
  }
  const timeoutSnapshot = nativeEvent(1, "sessions_v2", "tool_snapshot", {
    turn_id: 9,
    tool_index: 0,
    ready: true,
    tool_call: { id: toolCallId, type: "function",
      function: { name: "read", arguments: JSON.stringify({ filePath: "src/timeout.ts" }) } },
  }, [{ type: "native_trace", value: "native-timeout-snapshot" }])
  const timeoutResult = nativeEvent(2, "sessions_v2", "tool_result", {
    call_id: toolCallId,
    result: { role: "tool", tool_call_id: toolCallId,
      content: JSON.stringify(timeoutContent) },
  }, [{ type: "native_trace", value: "native-timeout-result" }])
  const unchangedSnapshot = structuredClone(timeoutSnapshot)
  const unchangedResult = structuredClone(timeoutResult)

  assert.equal(await rpc.call("presentation.begin", {
    conversationId, sendId, profile: { vendor: "openai", endpoint: "responses" },
  }), true)
  server.emitSessionEvent({ conversationId, sendId, event: timeoutSnapshot })
  server.emitSessionEvent({ conversationId, sendId, event: timeoutResult })
  const replies = await rpc.call("presentation.finish", { conversationId, sendId, through: 2 })
  assert.deepEqual(replies, [])

  await eventually(() => events.some(item => item.name === "presentation.render"
    && item.payload.row.type === "tool"
    && item.payload.row.callId === toolCallId
    && item.payload.row.lifecycle?.status === "completed"),
  "Workspace did not emit the completed timed-out tool row")
  const toolRows = events.filter(item => item.name === "presentation.render"
    && item.payload.row.type === "tool" && item.payload.row.callId === toolCallId)
  assert.ok(toolRows.some(item => item.payload.initial === true
    && item.payload.row.lifecycle?.status === "running"),
  "Original ready snapshot must render an initial running tool row")
  const completed = toolRows.findLast(item => item.payload.row.lifecycle?.status === "completed")
  assert.equal(completed.payload.row.name, "read")
  assert.equal(completed.payload.row.payload.success, false)
  assert.equal(completed.payload.row.payload.failureMessage, nativeError.message)
  assert.equal(completed.payload.row.callId, toolCallId)
  assert.equal(completed.payload.row.sendId, sendId)
  assert.deepEqual(events.filter(item => item.name === "workspace_error"), [])
  assert.equal(journal.head(), "0", "Private native timeout must not enter UI EventJournal")

  await rpc.call("presentation.checkpoint", { conversationId, sendId, through: 2, flush: true })
  await rpc.call("presentation.flush", { conversationId, sendId })
  assert.ok(reverseDb.some(item => item.name === "stage_session_delivery_chunk"))
  assert.ok(reverseDb.some(item => item.name === "commit_session_delivery"))
  assert.ok(existsSync(databaseFile))
  const db = new DatabaseSync(databaseFile, { readOnly: true })
  try {
    const receipts = db.prepare("SELECT payload_json FROM event_delivery_receipts ORDER BY rowid")
      .all().map(row => JSON.parse(row.payload_json))
    assert.deepEqual(receipts.map(item => item.type), ["tool_snapshot", "tool_result"])
    for (const original of [timeoutSnapshot, timeoutResult]) {
      const persisted = receipts.find(item => item.type === original.type)
      assert.ok(persisted, "Missing persisted native " + original.type)
      assert.equal(persisted.source, "sessions_v2")
      assert.equal(persisted.kind, original.kind)
      assert.equal(persisted.sequence, original.sequence)
      assert.equal(persisted.timestamp_ms, original.timestamp_ms)
      assert.equal(persisted.level, original.level)
      assert.deepEqual(persisted.data, original.data,
        "Root SQLite must preserve original native timeout result content without reformatting")
      for (const reference of original.references)
        assert.ok(persisted.references.some(ref => ref.type === reference.type
          && ref.value === reference.value), "Native reference was lost")
      assert.ok(persisted.references.some(ref => ref.type === "desktop_run_id"
        && ref.value === sendId), "Original dispatcher must stamp only the Send identity")
    }
    assert.deepEqual(JSON.parse(receipts[1].data.result.content), timeoutContent)
    assert.deepEqual(db.prepare("SELECT source, type FROM events ORDER BY row_position")
      .all().map(({ source, type }) => ({ source, type })), [
      { source: "sessions_v2", type: "tool_snapshot" },
      { source: "sessions_v2", type: "tool_result" },
    ])
  } finally { db.close() }
  assert.deepEqual(timeoutSnapshot, unchangedSnapshot, "HTTP emission mutated the native snapshot")
  assert.deepEqual(timeoutResult, unchangedResult, "HTTP emission mutated the native result")
})
