import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { createRequire } from "node:module"
import { createWorkspacePresentationOwner } from
  "../../../package/chat-workspace/src/backend/presentation.public.ts"
import { createDisplayProjectionOwner as createWorkspaceDisplayProjectionOwner } from
  "../../../package/chat-workspace/src/backend/display_projection.public.ts"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from
  "../../../package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts"
import { error, object, isRenderItem } from "@hh/desktop-protocol"

const toolDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const tokenDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))
// The original projection was rehomed to Chat. Exercise its direct Public API
// against the independently composed Chat HTTP/persistence presentation path.
const canonical = createWorkspaceDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const workspaceDisplay = createWorkspaceDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const references = [{ type: "desktop_run_id", value: "send-1" }]
const commands = [
  { index: 0, command: "echo first", terminalId: "term-physical", commandId: 3, status: "running", logPath: "3.log" },
  { index: 1, command: "echo second", terminalId: "term-physical", commandId: 4, status: "running", logPath: "4.log" },
]
const veryLargePosition = "9007199254740993"
const snapshot = {
  source: "sessions_v2", type: "tool_snapshot",
  row_position: veryLargePosition, timestamp_ms: 100,
  references, data: {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call-1", type: "function", function: {
      name: "TerminalWrite", arguments: JSON.stringify({
        terminalId: "term-physical", commands: ["echo first", "echo second"],
      }),
    } },
  },
}
const result = {
  source: "sessions_v2", type: "tool_result",
  row_position: "9007199254740994", timestamp_ms: 200,
  references, data: {
    call_id: "call-1", result: { role: "tool", tool_call_id: "call-1",
      content: JSON.stringify({ results: [{
        ok: true, value: { batch: true, terminalId: "term-physical", commands }, error: null,
      }] }),
    },
  },
}
const originalPosition = (input: typeof snapshot | typeof result) =>
  ({ ...input, row_position: BigInt(input.row_position) })
const location = join(tmpdir(), "workspace-presentation-parity-root")
const terminalRevision = { terminal_id: "term-physical", command_id: 4, revision: "2" }

function fixture(databaseResults: (name: string, input: Record<string, unknown>) =>
  unknown | Promise<unknown>) {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const presentation = createWorkspacePresentationOwner({
    databaseRoot: location,
    display: workspaceDisplay,
    toolDocument,
    tokenDocument,
    callRoot: async (op, args) => {
      expect(op).toBe("root.database.invoke")
      const name = args.name as string, input = args.input as Record<string, unknown>
      calls.push({ name, input })
      return { value: await databaseResults(name, input), error: null }
    },
    emit: () => { throw Error("Historical projection must not publish live render events") },
  })
  return { presentation, calls }
}

test("Workspace payload selection and initial terminal delta equal Chat's canonical display owner", async () => {
  const history = (_terminalId: string, commandId: number) =>
    ({ ansiBase64: Buffer.from(`native-${commandId}`).toString("base64"),
      completed: false })
  const { presentation, calls } = fixture((name, input) => {
    if (name !== "read_terminal_stream") throw Error(`Unexpected initial lookup: ${name}`)
    return history(input.terminal_id as string, input.command_id as number)
  })
  try {
    expect(presentation.payloadTypes()).toEqual(canonical.displayPayloadTypes(toolDocument))
    const direct = canonical.createDisplayProjection("conversation", toolDocument, {
      tool: async () => null, row: async () => null, terminal: async (id, commandId) =>
        history(id, commandId),
    })
    await direct.event(originalPosition(snapshot))
    await direct.event(originalPosition(result))
    await direct.terminal(terminalRevision)
    const expected = direct.changes()
    const actual = await presentation.displayDelta({
      conversationId: "conversation", events: [snapshot, result],
      terminals: [terminalRevision], initial: true,
    })
    expect(actual).toEqual(expected)
    expect(actual.tools[0]?.snapshot_position).toBe(veryLargePosition)
    expect(actual.rows[0]?.id).toBe(
      "tool-" + createHash("sha256").update(JSON.stringify([
        "conversation", "send-1", "1", "call-1",
      ])).digest("hex"))
    expect(calls.every(call => call.name === "read_terminal_stream")).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call.input.directory).toBe(join(location, "conversation"))
      expect(call.input.file).toBe("conversation.db")
    }
  } finally { await presentation.close() }
})

test("Workspace incremental revision reads Root tool/row/terminal caches and matches canonical Chat changes", async () => {
  const previous = canonical.createDisplayProjection("conversation", toolDocument, {
    tool: async () => null, row: async () => null,
    terminal: async (_terminalId, commandId) => ({
      ansiBase64: Buffer.from(`native-${commandId}`).toString("base64"), completed: false,
    }),
  })
  await previous.event(originalPosition(snapshot))
  await previous.event(originalPosition(result))
  const cached = previous.changes()
  const persistedTool = cached.tools[0]!
  const persistedRow = cached.rows[0]!.row
  const terminalHistory = (_id: string, commandId: number) => ({
    ansiBase64: Buffer.from(`native-${commandId}`).toString("base64"),
    completed: commandId === 4,
  })
  const direct = canonical.createDisplayProjection("conversation", toolDocument, {
    tool: async identity => identity.terminal_id === "term-physical" ? persistedTool : null,
    row: async id => id === persistedRow.id ? persistedRow : null,
    terminal: async (id, commandId) => terminalHistory(id, commandId),
  })
  await direct.terminal(terminalRevision)
  const { presentation, calls } = fixture((name, input) => {
    if (name === "read_display_cache_tool") return persistedTool
    if (name === "read_display_cache_row") return persistedRow
    if (name === "read_terminal_stream")
      return terminalHistory(input.terminal_id as string, input.command_id as number)
    throw Error("Unsupported database read")
  })
  try {
    const actual = await presentation.displayDelta({
      conversationId: "conversation", events: [], terminals: [terminalRevision],
    })
    expect(actual).toEqual(direct.changes())
    expect(calls.map(call => call.name)).toContain("read_display_cache_tool")
    expect(calls.map(call => call.name)).toContain("read_display_cache_row")
    expect(calls.map(call => call.name)).toContain("read_terminal_stream")
    expect(calls.find(call => call.name === "read_display_cache_tool")?.input)
      .toMatchObject({ terminal_id: "term-physical", command_id: 4 })
    expect(calls.find(call => call.name === "read_display_cache_row")?.input)
      .toMatchObject({ row_id: persistedRow.id })
    for (const call of calls)
      expect(call.input).toMatchObject({
        directory: join(location, "conversation"), file: "conversation.db",
      })
  } finally { await presentation.close() }
})

test("Workspace display delta rejects malformed owner, positions and terminal identities with six fields", async () => {
  const { presentation, calls } = fixture(() => null)
  try {
    const invalid = [
      { conversationId: "../other", events: [], terminals: [] },
      { conversationId: "conversation", events: [{ ...snapshot, row_position: "invalid" }], terminals: [] },
      { conversationId: "conversation", events: [{ ...snapshot, row_position: 0 }], terminals: [] },
      { conversationId: "conversation", events: [], terminals: [{ ...terminalRevision, terminal_id: "" }] },
      { conversationId: "conversation", events: [], terminals: [{ ...terminalRevision, command_id: 0 }] },
    ]
    for (const input of invalid) {
      try { await presentation.displayDelta(input); throw Error("Expected validation failure") }
      catch (failure) {
        expect(failure).toMatchObject({
          source: "chat_workspace", operation: expect.any(String),
          type: "protocol_error", message: expect.any(String), data: expect.any(Array),
          causes: expect.any(Array),
        })
      }
    }
    expect(calls).toHaveLength(0)
  } finally { await presentation.close() }
})

test("Workspace display cache lookup propagates original Root database HHError without flattening", async () => {
  const rootError = {
    source: "sqlite", operation: "read_display_cache_tool", type: "system_error",
    message: "Locked", data: [{ sqlite: 5 }], causes: [{
      source: "win32", operation: "OpenFile", type: "system_error",
      message: "Sharing violation", data: [{ code: 32 }], causes: [],
    }],
  }
  const owner = createWorkspacePresentationOwner({
    databaseRoot: location,
    display: workspaceDisplay,
    toolDocument,
    tokenDocument,
    callRoot: async () => ({ value: null, error: rootError }),
    emit: () => {},
  })
  try {
    await expect(owner.displayDelta({
      conversationId: "conversation", events: [], terminals: [terminalRevision],
    })).rejects.toEqual(rootError)
  } finally { await owner.close() }
})

test("independent Workspace service bundles display projection without importing Root Backend implementation", async () => {
  const repository = fileURLToPath(new URL("../../..", import.meta.url))
  const hostRequire = createRequire(resolve(repository, "host/desktop/package.json"))
  const { build } = hostRequire("esbuild") as typeof import("esbuild")
  const output = await build({
    entryPoints: [resolve(repository, "plugins/chat-workspace/scripts/workspace-backend-cli.mjs")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    write: false,
    metafile: true,
    logLevel: "silent",
    alias: {
      "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
      "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
    },
    nodePaths: [
      resolve(repository, "host/desktop/node_modules"),
      resolve(repository, "backend/node_modules"),
      resolve(repository, "package/chat-workspace/node_modules"),
    ],
  })
  const inputs = Object.keys(output.metafile!.inputs).map(path => path.replaceAll("\\", "/"))
  expect(inputs.some(path => path.includes("backend/src/backend/"))).toBe(false)
  expect(inputs.some(path =>
    path.endsWith("package/chat-workspace/src/backend/display_projection.public.ts"))).toBe(true)
  expect(output.outputFiles?.[0]?.contents.length ?? 0).toBeGreaterThan(0)
})
