import { test, expect } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionToolExecutorOwner } from "../src/backend/session_tool_executor.public.js"

type Packet = Record<string, unknown>
const tool = (id: string, name: string, args: object): Packet => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
})
const request = (id: string, call: Packet, extra: Packet = {}): Packet => ({
  version: 1, id, operation: "execute", lane: "ordinary", call, ...extra,
})
const deferred = <T>() => {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>(done => { resolve = done }), resolve }
}

class MockChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly grants: Packet[] = []
  readonly executions: Packet[] = []
  readonly pendingExecutions: Packet[] = []
  readonly initializations: Packet[] = []
  grantSeen = deferred<void>()
  executionSeen = deferred<void>()
  holdGrants = false
  holdExecutions = false
  rejectGrant = false
  constructor() {
    super()
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        const packet: Packet = JSON.parse(chunk.toString("utf8"))
        if (packet.operation === "init") {
          this.initializations.push(packet)
          this.reply({ operation: "ready", error: null })
        }
        else if (packet.operation === "grant") {
          this.grants.push(packet)
          this.grantSeen.resolve()
          if (!this.holdGrants) this.ackGrant()
        } else if (packet.operation === "execute") {
          this.executions.push(packet)
          this.executionSeen.resolve()
          if (this.holdExecutions) this.pendingExecutions.push(packet)
          else this.completeExecution(packet)
        } else if (packet.operation === "finish")
          this.reply({ operation: "finished", id: packet.id, value: true, error: null })
        done()
      },
    })
    this.stdin.once("finish", () => {
      this.stdout.end()
      this.emit("close", 0, null)
    })
  }
  completeExecution(packet: Packet = this.pendingExecutions.shift()!) {
    if (!packet) throw Error("No pending execution")
          this.reply({ operation: "event", event: {
            source: "sessions_v2", type: "tool_activity", level: 2, references: [], data: { original: true },
          } })
          const call = packet.call as Packet
          this.reply({ operation: "executed", id: packet.id,
            value: { tool_call: call, result_message: {
              role: "tool", tool_call_id: call.id, content: "{}",
            } }, error: null })
  }
  reply(packet: Packet) { this.stdout.write(JSON.stringify({ version: 1, ...packet }) + "\n") }
  ackGrant() {
    const grant = this.grants.at(-1)
    if (!grant) throw Error("No pending direct grant")
    this.reply({ operation: "granted", id: grant.id,
      value: !this.rejectGrant, error: this.rejectGrant ? {
        source: "session_tool_executor_v2", operation: "grant", type: "validation_error",
        message: "Native policy rejected", data: [], causes: [],
      } : null })
  }
  kill() { this.stdin.end(); return true }
}

async function fixture(reportProgress?: (input: {
  conversationId: string; sendId: string; turnId: string; toolIndex: string;
  toolCallId: string; requestId: string; offset: number; events: Packet[]
}) => Promise<void>, conversationDbPath?: string,
  approveTool?: Parameters<typeof createSessionToolExecutorOwner>[0]["approveTool"]) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "hh-session-grant-")))
  const child = new MockChild()
  let released = 0
  const policy: Packet = {
    workspace_path: folder, runtime_path: join(folder, "runtimev2.toml"),
    workspace_mode: "workspace_ro_ask", workspace_read_only: true,
    write_paths: [], filesystem_permissions: [{ path: folder, access: "read_only" }],
    network_access: "none", host_loopback: false, tool_definitions: [], tool_groups: {},
    tool_result_timeout_ms: 120000,
  }
  const owner = createSessionToolExecutorOwner({
    executable: "native.exe",
    launchExecutor: (() => child) as never,
    async resolvePolicy() { return { policy, async release() { released++ } } },
    report(cause) { throw cause },
    ...(reportProgress ? { reportProgress } : {}),
    approveTool,
  })
  const ready = await owner.prepare("conversation", "send", conversationDbPath ?? folder)
  expect(ready).toEqual({ policy })
  return { folder, child, owner, policy,
    async close() { await owner.release("conversation", "send"); await owner.close()
      await rm(folder, { recursive: true, force: true }); expect(released).toBe(1) } }
}

const dispatch = (f: Awaited<ReturnType<typeof fixture>>, packet: Packet,
  turnId: string, toolIndex: string) => {
  const call = packet.call as Packet
  return f.owner.toolDispatch("conversation", "send", {
    turnId, toolIndex, toolCallId: call.id as string,
  }, { ...packet, turn_id: turnId, tool_index: toolIndex })
}

test("native init writes terminal logs to Chat-owned conversation directory, never Root history", async () => {
  const base = await mkdtemp(join(tmpdir(), "hh-chat-terminal-init-"))
  const chatConversation = join(base, "chat-workspace", "conversation")
  const flatRoot = join(base, "root-history", "conversation")
  await Promise.all([mkdir(chatConversation, { recursive: true }),
    mkdir(flatRoot, { recursive: true })])
  const f = await fixture(undefined, chatConversation)
  try {
    expect(f.child.initializations).toHaveLength(1)
    const init = f.child.initializations[0]!
    expect(init.operation).toBe("init")
    expect((init.policy as Packet).conversation_db_path).toBe(chatConversation)
    expect((init.policy as Packet).conversation_db_path).not.toBe(flatRoot)
    expect(join((init.policy as Packet).conversation_db_path as string, "terminal_logs",
      "term-physical", "terminal.log")).toBe(join(chatConversation,
      "terminal_logs", "term-physical", "terminal.log"))
  } finally { await f.close(); await rm(base, { recursive: true, force: true }) }
})

test("Workspace-owned grant waits for direct child ACK; Session permissions use Chat policy", async () => {
  const f = await fixture()
  try {
    f.child.holdGrants = true
    const grant = f.owner.grantWorkspace("conversation", "send", f.folder)
    await f.child.grantSeen.promise
    expect(f.policy.write_paths).toEqual([])
    const callsBeforeAck = f.child.executions.length
    const pendingPermissions = dispatch(f,
      request("tool.reply.1.1", tool("perm", "SessionPermissions", {})), "1", "1")
    expect(f.child.executions.length).toBe(callsBeforeAck)
    f.child.ackGrant()
    expect(await grant).toEqual({ granted: true })
    expect(f.policy.write_paths).toEqual([f.folder])
    expect(f.policy.workspace_read_only).toBe(false)
    expect(f.policy.filesystem_permissions).toEqual([])
    const permissions = await pendingPermissions
    const nested = JSON.parse((permissions.value as Packet).result_message
      ? ((permissions.value as Packet).result_message as Packet).content as string : "{}")
    expect(nested.results[0].value.active_repository).toBe(f.folder)
    expect(nested.results[0].value.additional_writable_directories).toEqual([f.folder])
    expect(nested.results[0].value.filesystem_access).toBe("read_write")

    for (const [id, callId] of [["tool.reply.1.2", "direct"], ["tool.reply.1.3", "parent/child/0"]]) {
      const result = await dispatch(f,
        request(id, tool(callId, "RequestWorkspaceAccess", { path: f.folder })), "1", "2")
      expect(JSON.parse(((result.value as Packet).result_message as Packet).content as string).status)
        .toBe("approved")
    }
    expect(f.child.executions).toEqual([])
  } finally { await f.close() }
})

test("Terminal consent is consumed once by exact derived ID and commands; Session cannot forge grants", async () => {
  const f = await fixture()
  try {
    expect(await f.owner.grantTerminal("conversation", "send", {
      turnId: "8", toolIndex: "3", toolCallId: "batch", childIndex: 1,
      commands: ["echo allowed"],
    })).toEqual({ granted: true })
    const approved = tool("batch/child/1", "TerminalRun",
      { commands: ["echo allowed"], sandbox: false })
    const first = await dispatch(f, request("tool.reply.2.1", approved), "8", "3")
    expect(first.operation).toBe("executed")
    expect(f.child.executions[0].trusted_unsandboxed).toBe(true)
    expect(first.events).toEqual([{
      source: "sessions_v2", type: "tool_activity", level: 2,
      references: [], data: { original: true },
    }])

    await expect(dispatch(f, request("tool.reply.2.2", approved), "8", "3"))
      .rejects.toMatchObject({ operation: "tool_dispatch", type: "state_error" })
    const unapproved = tool("batch/child/2", "TerminalRun",
      { commands: ["echo allowed"], sandbox: false })
    expect((await dispatch(f, request("tool.reply.2.7", unapproved), "8", "3"))
      .operation).toBe("executed")
    expect(f.child.executions[1].trusted_unsandboxed).toBe(false)
    await expect(f.owner.grantTerminal("conversation", "send", {
      turnId: "8", toolIndex: "3", toolCallId: "batch", childIndex: 1,
      commands: ["echo allowed"],
    })).rejects.toMatchObject({ operation: "grant_terminal", type: "state_error" })

    await expect(f.owner.toolFinish("conversation", "send", {
      version: 1, id: "tool.reply.2.3", operation: "grant",
      write_paths: [f.folder], workspace_read_only: false, filesystem_permissions: [],
    })).rejects.toMatchObject({ operation: "tool_finish", type: "protocol_error" })
    expect(f.child.grants.length).toBe(0)

    await expect(dispatch(f,
      request("tool.reply.2.4", approved, { trusted_unsandboxed: true }), "8", "3"))
      .rejects.toMatchObject({ operation: "tool_dispatch", type: "protocol_error" })
    expect(f.child.executions).toHaveLength(2)

    await f.owner.grantTerminal("conversation", "send", {
      turnId: "8", toolIndex: "4", toolCallId: "direct",
      commands: ["echo original"],
    })
    expect((await dispatch(f, request("tool.reply.2.5", tool("direct", "TerminalRun",
      { commands: ["echo changed"], sandbox: false })), "8", "4"))
      .operation).toBe("failed")
    expect(f.child.executions).toHaveLength(2)

    await f.owner.grantTerminal("conversation", "send", {
      turnId: "9", toolIndex: "1", toolCallId: "direct-success",
      commands: ["echo direct"],
    })
    expect((await dispatch(f, request("tool.reply.2.6", tool("direct-success", "TerminalRun",
      { commands: ["echo direct"], sandbox: false })), "9", "1"))
      .operation).toBe("executed")
    expect(f.child.executions.at(-1)?.trusted_unsandboxed).toBe(true)
    expect(f.child.executions).toHaveLength(3)
  } finally { await f.close() }
})

test("rejected native workspace ACK leaves the Chat policy unchanged", async () => {
  const f = await fixture()
  try {
    f.child.rejectGrant = true
    await expect(f.owner.grantWorkspace("conversation", "send", f.folder)).rejects.toMatchObject({
      source: "session_tool_executor_v2", operation: "grant",
    })
    expect(f.policy.write_paths).toEqual([])
    expect(f.policy.workspace_read_only).toBe(true)
  } finally { await f.close() }
})

test("Direct grant remains ordered behind a running ordinary job and gates later stdio execute", async () => {
  const f = await fixture()
  try {
    f.child.holdExecutions = true
    f.child.holdGrants = true
    const first = dispatch(f,
      request("tool.reply.3.1", tool("first", "read", { path: "README.md" })),
      "3", "1")
    await f.child.executionSeen.promise
    const write = f.owner.grantWorkspace("conversation", "send", f.folder)
    await f.child.grantSeen.promise
    const second = dispatch(f,
      request("tool.reply.3.2", tool("second", "read", { path: "README.md" })),
      "3", "2")
    expect(f.child.executions).toHaveLength(1)
    expect(f.policy.write_paths).toEqual([])
    f.child.completeExecution()
    expect((await first).operation).toBe("executed")
    expect(f.child.executions).toHaveLength(1)
    f.child.holdExecutions = false
    f.child.ackGrant()
    expect(await write).toEqual({ granted: true })
    expect((await second).operation).toBe("executed")
    expect(f.child.executions).toHaveLength(2)
  } finally { await f.close() }
})

test("physical Workspace RPC sends original native packet through the prepared resident once", async () => {
  const f = await fixture()
  try {
    const call = tool("rpc-read", "read", { path: "README.md" })
    const packet = { ...request("tool.reply.9.1", call),
      turn_id: "9", tool_index: "1" }
    const route = { turnId: "9", toolIndex: "1", toolCallId: "rpc-read" }
    const reply = await f.owner.toolDispatch("conversation", "send", route, packet)
    expect(reply).toMatchObject({
      version: 1, id: packet.id, operation: "executed", error: null,
      value: { tool_call: call, result_message: {
        role: "tool", tool_call_id: "rpc-read", content: "{}",
      } },
    })
    expect(reply.events).toEqual([{
      source: "sessions_v2", type: "tool_activity", level: 2,
      references: [], data: { original: true },
    }])
    expect(f.child.executions).toHaveLength(1)
    expect(await f.owner.toolDispatch("conversation", "send", route, packet)).toEqual(reply)
    expect(f.child.executions).toHaveLength(1)
    const siblingCall = tool("rpc-read/child/1", "read", { path: "sibling.txt" })
    const sibling = { ...packet, id: "tool.reply.9.5", call: siblingCall }
    const siblingResult = await f.owner.toolDispatch("conversation", "send", {
      ...route, toolCallId: siblingCall.id as string,
    }, sibling)
    expect((siblingResult.value as Packet).tool_call).toEqual(siblingCall)
    expect(siblingResult.events).toEqual(reply.events)
    expect(f.child.executions).toHaveLength(2)
    await expect(f.owner.toolDispatch("conversation", "send", {
      ...route, toolCallId: "changed",
    }, packet)).rejects.toMatchObject({ type: "protocol_error" })
    await expect(f.owner.toolDispatch("conversation", "send", route, {
      ...packet, id: "tool.reply.9.2", call: tool("other", "read", {}),
    })).rejects.toMatchObject({ type: "protocol_error" })
    await expect(f.owner.toolDispatch("conversation", "send", route, {
      ...packet, id: "tool.reply.9.2", trusted_unsandboxed: true,
    })).rejects.toMatchObject({ type: "protocol_error" })
    await expect(f.owner.toolDispatch("conversation", "send", route, {
      ...packet, id: "tool.reply.9.2",
    })).rejects.toMatchObject({ type: "state_error" })
    const finish = { version: 1, id: "tool.reply.9.3", operation: "finish" }
    const finished = await f.owner.toolFinish("conversation", "send", finish)
    expect(finished).toEqual({
      version: 1, id: finish.id, operation: "finished",
      events: [], value: true, error: null,
    })
    expect(await f.owner.toolFinish("conversation", "send", finish)).toEqual(finished)
    await expect(f.owner.toolFinish("conversation", "send", {
      ...finish, id: "tool.reply.9.4", operation: "grant",
    })).rejects.toMatchObject({ type: "protocol_error" })
  } finally { await f.close() }
})

test("RPC retains native event ownership across queued child tools and denies changed terminal approval coordinates", async () => {
  const f = await fixture()
  try {
    f.child.holdExecutions = true
    const route = { turnId: "11", toolIndex: "2", toolCallId: "batch/child/0" }
    const first = f.owner.toolDispatch("conversation", "send", route,
      { ...request("tool.reply.11.1", tool(route.toolCallId, "read", {})),
        turn_id: route.turnId, tool_index: route.toolIndex })
    await f.child.executionSeen.promise
    const secondRoute = { ...route, toolCallId: "batch/child/1" }
    const second = f.owner.toolDispatch("conversation", "send", secondRoute,
      { ...request("tool.reply.11.2", tool(secondRoute.toolCallId, "read", {})),
        turn_id: route.turnId, tool_index: route.toolIndex })
    expect(f.child.executions).toHaveLength(1)
    f.child.holdExecutions = false
    f.child.completeExecution()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(f.child.executions).toHaveLength(2)
    expect(firstResult.events).toHaveLength(1)
    expect(secondResult.events).toHaveLength(1)

    await f.owner.grantTerminal("conversation", "send", {
      turnId: "12", toolIndex: "2", toolCallId: "terminal/child/0",
      commands: ["echo approved"],
    })
    const unauthorized = await f.owner.toolDispatch("conversation", "send", {
      turnId: "13", toolIndex: "2", toolCallId: "terminal/child/0",
    }, {
      ...request("tool.reply.13.3", tool("terminal/child/0", "TerminalRun",
        { commands: ["echo approved"], sandbox: false })),
      turn_id: "13", tool_index: "2",
    })
    expect(unauthorized).toMatchObject({
      version: 1, operation: "failed", value: null,
      error: { operation: "grant_terminal", type: "permission_denied" },
    })
    expect(f.child.executions).toHaveLength(2)
  } finally { await f.close() }
})

test("native progress reaches Root incrementally and final packet still contains all original events", async () => {
  const reports: Packet[] = []
  const f = await fixture(async item => {
    reports.push(item)
    expect(item.requestId).toBe("tool.reply.15.1")
    expect(item.offset).toBe(0)
    expect(item.events).toEqual([{
      source: "sessions_v2", type: "tool_activity", level: 2,
      references: [], data: { original: true },
    }])
  })
  try {
    const call = tool("progress-test", "read", { path: "README.md" })
    const response = await f.owner.toolDispatch("conversation", "send",
      { turnId: "15", toolIndex: "3", toolCallId: call.id as string },
      { ...request("tool.reply.15.1", call), turn_id: "15", tool_index: "3" })
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      conversationId: "conversation", sendId: "send", turnId: "15",
      toolIndex: "3", toolCallId: "progress-test",
    })
    expect(response.events).toEqual(reports[0]!.events)
    expect(response.operation).toBe("executed")
  } finally { await f.close() }
})

test("live native progress is forwarded before long-running execution completes", async () => {
  const reported = deferred<void>()
  const frames: Packet[] = []
  const f = await fixture(async frame => {
    frames.push(frame)
    if (frames.length === 1) reported.resolve()
  })
  try {
    f.child.holdExecutions = true
    const call = tool("slow-tool", "read", { path: "README.md" })
    const running = f.owner.toolDispatch("conversation", "send",
      { turnId: "16", toolIndex: "3", toolCallId: call.id as string },
      { ...request("tool.reply.16.1", call), turn_id: "16", tool_index: "3" })
    await f.child.executionSeen.promise
    f.child.reply({ operation: "event", event: {
      source: "sessions_v2", type: "tool_activity", level: 2,
      references: [], data: { phase: "running" },
    } })
    await reported.promise
    expect(frames[0]).toMatchObject({ requestId: "tool.reply.16.1", offset: 0 })
    expect(f.child.pendingExecutions).toHaveLength(1)
    f.child.completeExecution()
    const final = await running
    expect(frames).toHaveLength(2)
    expect(frames[1]!.offset).toBe(1)
    expect(final.events).toEqual([...frames[0]!.events, ...frames[1]!.events])
    expect(final.operation).toBe("executed")
  } finally { await f.close() }
})


test("Chat applies a local workspace decision before returning the original tool result", async () => {
  const reply = deferred<string>()
  const prompt = deferred<string>()
  const f = await fixture(undefined, undefined, request => {
    expect(request.action).toBe("workspace_access")
    expect(request.toolCallId).toBe("local-access")
    if (request.action !== "workspace_access") throw Error("Wrong approval action")
    prompt.resolve(request.path)
    return reply.promise
  })
  try {
    f.child.holdGrants = true
    const call = tool("local-access", "RequestWorkspaceAccess", { path: f.folder })
    const result = dispatch(f, request("tool.reply.41.1", call), "1", "2")
    expect(await prompt.promise).toBe(f.folder)
    expect(f.child.grants).toHaveLength(0)
    reply.resolve(f.folder)
    await f.child.grantSeen.promise
    expect(f.policy.write_paths).toEqual([])
    f.child.ackGrant()
    const packet = await result
    expect((packet.value as Packet).tool_call).toEqual(call)
    expect(JSON.parse(((packet.value as Packet).result_message as Packet).content as string).status).toBe("approved")
    expect(f.policy.write_paths).toEqual([f.folder])
    expect(f.child.executions).toEqual([])
  } finally { await f.close() }
})

test("Chat applies local terminal consent to only the matching native call", async () => {
  const seen: string[] = []
  const f = await fixture(undefined, undefined, async request => {
    expect(request.action).toBe("terminal_unsandboxed")
    seen.push(request.toolCallId)
    return request.toolCallId === "batch/child/0"
  })
  try {
    const args = { sandbox: false, commands: ["echo test"] }
    await dispatch(f, request("tool.reply.42.1", tool("batch/child/0", "TerminalRun", args)), "8", "3")
    await dispatch(f, request("tool.reply.42.2", tool("batch/child/1", "TerminalRun", args)), "8", "3")
    await dispatch(f, request("tool.reply.42.3", tool("sandboxed", "TerminalRun",
      { ...args, sandbox: true })), "8", "4")
    expect(seen).toEqual(["batch/child/0", "batch/child/1"])
    expect(f.child.executions.map(packet => packet.trusted_unsandboxed)).toEqual([true, false, false])
  } finally { await f.close() }
})

test("Releasing a Send while Chat is waiting for consent prevents a late grant", async () => {
  const prompted = deferred<void>()
  const f = await fixture(undefined, undefined, request => {
    prompted.resolve()
    return new Promise(resolve => request.signal.addEventListener("abort", () => resolve(false), { once: true }))
  })
  try {
    const result = dispatch(f, request("tool.reply.43.1", tool("cancelled-access",
      "RequestWorkspaceAccess", { path: f.folder })), "1", "0")
    const rejected = result.then(() => null, cause => cause)
    await prompted.promise
    await f.owner.release("conversation", "send")
    expect(await rejected).toMatchObject({ type: "cancelled" })
    expect(f.child.grants).toEqual([])
    expect(f.child.executions).toEqual([])
  } finally { await f.close() }
})
