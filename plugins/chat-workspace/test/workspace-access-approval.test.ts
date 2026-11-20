import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from
  "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent, WorkspaceAccessApproval } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ value, error: null })
async function until(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw Error("workspace approval did not settle")
}

async function scenario(outcome: "allow" | "deny" | "cancel" | "close", nestedExecute = false) {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "workspace-consent-"))
  const workspace = join(temporary, "repo"), external = join(temporary, "other-repo")
  await Promise.all([mkdir(workspace), mkdir(external)])
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const events: SessionEvent[] = []
  const hostEvents: HostEvent[] = []
  let resume: (() => void) | undefined, seq = 0, approved = false
  const emit = (source: string, type: string, data: unknown = {}) => {
    events.push({ kind: "event", sequence: ++seq, timestamp_ms: Date.now(),
      source, type, data, level: 2,
      references: source === "provider" ? [{ type: "stream_id", value: "permission-fixture" }] : [] })
    resume?.(); resume = undefined
  }
  const parentCallId = "request-access-call"
  const displayCallId = nestedExecute ? parentCallId + "/child/0" : parentCallId
  const toolCall = { id: parentCallId, type: "function",
    function: nestedExecute
      ? { name: "Execute", arguments: JSON.stringify({ calls: [{ id: "grant", tool: "RequestWorkspaceAccess",
        data: { path: external } }] }) }
      : { name: "RequestWorkspaceAccess", arguments: JSON.stringify({ path: external }) } }
  const childCall = { id: displayCallId, type: "function",
    function: { name: "RequestWorkspaceAccess", arguments: JSON.stringify({ path: external }) } }
  const status = () => ({ turn_id: 1n, model_finished: true,
    tools_seen: 1n, tools_completed: approved ? 1n : 0n,
    next_tool: approved ? null : { tool_index: 0n, ready: true, tool_call: toolCall },
  })
  const session: PluginHandle = { async invoke(name, args) {
    calls.push({ name, args })
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(args.raw)
    if (name === "stream_event") {
      while (!events.length) await new Promise<void>(done => { resume = done })
      return ok(events.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(null)
    if (name === "cancel_session") {
      emit("sessions_v2", "cancel_finished", { command_id: args.command_id })
      emit("session_runtime", "command_finished", { command_id: args.command_id })
      return ok({ command_id: args.command_id, submitted: true })
    }
    if (name === "start_request") {
      emit("sessions_v2", "request_start", { turn_id: 1n })
      emit("sessions_v2", "tool_snapshot", { turn_id: 1n, tool_index: 0n,
        tool_call: toolCall, ready: true })
      emit("sessions_v2", "tool_ready", { tool_index: 0n })
    }
    if (name === "approve_tool") {
      approved = true
      if (nestedExecute) {
        emit("sessions_v2", "tool_batch_snapshot", { turn_id: 1n, tool_index: 0n,
          batch_parent_call_id: parentCallId, batch_child_id: "grant", tool_call: childCall, ready: true })
        emit("sessions_v2", "tool_batch_result", {
          batch_parent_call_id: parentCallId, batch_child_id: "grant",
          call_id: displayCallId, result: { role: "tool", tool_call_id: displayCallId,
            content: JSON.stringify({ results: [{ ok: true, error: null,
              value: { status: outcome === "allow" ? "approved" : "denied", path: external } }] }) },
        })
      } else {
        emit("sessions_v2", "tool_result", { turn_id: 1n, tool_index: 0n,
          call_id: parentCallId, result: {
            role: "tool", tool_call_id: parentCallId, content: JSON.stringify({ status: "granted" }),
          } })
      }
    }
    if (name === "complete_request") {
      // A successful model Send has a visible assistant outcome, not merely a
      // tool permission receipt. This fixture must exercise a valid EOF.
      emit("provider", "content_snapshot", { phase: "request", content: "Permission operation concluded" })
      emit("sessions_v2", "request_finished")
      emit("sessions_v2", "session_finished")
    }
    if (name === "close") emit("session_runtime", "command_finished", { command_id: args.command_id })
    return ok({ command_id: args.command_id,
      state: name === "complete_request" ? "finished" : "completed",
      result: name === "request_status" || name === "approve_tool" ? status() : name === "runtime_terminals" ? [] : null })
  } }
  const model = { model_id: "m", provider: "openai", name: "Mock", reasoning_efforts: [] }
  const catalog: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model] : model) } }
  const database = createConversationStore()
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "session.runtime" ? session
      : capability === "database.events" ? database : catalog)
  } }
  const host = await createDesktopHost(config, registry, event => hostEvents.push(event), undefined, undefined)
  let closed = false
  try {
    const owner = (await host.request({ method: "bootstrap" }) as Bootstrap).selectedId
    const stranger = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    await host.request({ method: "open", conversationId: owner, viewId: "workspace-test-view" })
    await host.request({ method: "send", input: { type: "send", id: "send-workspace-access",
      conversationId: owner, text: "Please modify the other workspace", items: {
        model_id: "m", access: "none", filesystem_mode: "workspace_rw_ask",
      } } })
    await until(() => hostEvents.some(event => event.type === "workspace_access_requested"))
    const started = hostEvents.find(event => event.type === "workspace_access_requested") as
      Extract<HostEvent, { type: "workspace_access_requested" }>
    const approval: WorkspaceAccessApproval = started.approval
    expect(approval).toMatchObject({ conversationId: owner, sendId: "send-workspace-access",
      path: external, toolCallId: displayCallId })
    // Consent visibility comes from the RAM-worker row handoff. The native
    // pending-approval notification can legitimately precede that async render.
    await until(() => hostEvents.some(event => event.type === "render"
      && event.conversationId === owner && event.change.type === "append"
      && event.change.items.some(item => item.type === "tool"
        && item.name === "RequestWorkspaceAccess" && item.callId === approval.toolCallId)))
    const placeholders = hostEvents.filter((event): event is Extract<HostEvent, { type: "render" }> =>
      event.type === "render" && event.conversationId === owner && event.change.type === "append"
        && event.change.items.some(item => item.type === "tool" && item.name === "RequestWorkspaceAccess"
          && item.callId === approval.toolCallId))
    expect(placeholders).toHaveLength(1)
    expect(await host.request({ method: "workspace_access_pending" })).toEqual([approval])
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).pendingWorkspaceAccess).toEqual([approval])
    await expect(host.request({ method: "workspace_access_decision", conversationId: stranger.id,
      requestId: approval.requestId, allow: true })).rejects.toMatchObject({ operation: "workspace_access_decision" })
    expect(calls.some(call => call.name === "approve_tool" || call.name === "grant_sandbox_write")).toBe(false)
    if (outcome === "allow" || outcome === "deny") {
      expect(await host.request({ method: "workspace_access_decision", conversationId: owner,
        requestId: approval.requestId, allow: outcome === "allow" })).toEqual({ accepted: true, requestId: approval.requestId })
      await until(() => hostEvents.some(event => event.type === "activity"
        && event.activity.status !== "running" && event.activity.conversationId === owner))
      expect(hostEvents.filter(event => event.type === "error")).toEqual([])
      expect(hostEvents.some(event => event.type === "activity"
        && event.activity.status === "completed" && event.activity.conversationId === owner)).toBe(true)
      expect(calls.filter(call => ["grant_sandbox_write", "approve_tool"].includes(call.name))
        .map(call => call.name)).toEqual(outcome === "allow"
          ? ["grant_sandbox_write", "approve_tool"] : ["approve_tool"])
      expect(hostEvents.filter((event): event is Extract<HostEvent, { type: "render" }> =>
        event.type === "render" && event.conversationId === owner && event.change.type === "append"
          && event.change.items.some(item => item.type === "tool" && item.name === "RequestWorkspaceAccess"
            && item.callId === approval.toolCallId))).toHaveLength(1)
      if (nestedExecute) {
        const placeholder = placeholders[0]!.change
        if (placeholder.type !== "append") throw Error("Expected one workspace access placeholder")
        const id = placeholder.items.find(item => item.type === "tool" && item.name === "RequestWorkspaceAccess")?.id
        await until(() => hostEvents.some(event => event.type === "render"
          && event.conversationId === owner && event.change.type === "update"
          && event.change.id === id && event.change.item.type === "tool"
          && event.change.item.lifecycle?.status === "completed"))
        expect(hostEvents.filter(event => event.type === "render" && event.change.type === "append"
          && event.change.items.some(item => item.type === "tool"
            && item.callId === displayCallId))).toHaveLength(1)
      }
    } else if (outcome === "cancel") {
      expect(await host.request({ method: "cancel", conversationId: owner }))
        .toEqual({ accepted: true, sendId: "send-workspace-access" })
      await until(() => hostEvents.some(event => event.type === "activity"
        && event.activity.status === "completed" && event.activity.conversationId === owner))
      expect(calls.some(call => call.name === "grant_sandbox_write" || call.name === "approve_tool")).toBe(false)
    } else {
      await host.close(); closed = true
      expect(calls.some(call => call.name === "grant_sandbox_write" || call.name === "approve_tool")).toBe(false)
    }
    expect(await host.request({ method: "workspace_access_pending" }).catch(() => [])).toEqual([])
    expect(hostEvents).toContainEqual({ type: "workspace_access_resolved",
      conversationId: owner, requestId: approval.requestId })
    if (!closed) await expect(host.request({ method: "workspace_access_decision", conversationId: owner,
      requestId: approval.requestId, allow: true })).rejects.toMatchObject({ operation: "workspace_access_decision" })
  } finally {
    if (!closed) await host.close()
    await rm(temporary, { recursive: true, force: true })
  }
}

test("Desktop Host keeps an inline workspace approval pending until an owner grants it", async () => {
  await scenario("allow")
}, 20000)
test("Desktop Host explicit refusal keeps the following native tool sandboxed", async () => {
  await scenario("deny")
}, 20000)
test("Execute child RequestWorkspaceAccess updates its original pending tool row", async () => {
  await scenario("allow", true)
}, 20000)
test("Desktop Host cancels and rejects stale workspace access decisions", async () => {
  await scenario("cancel")
}, 20000)
test("Desktop Host close rejects waiting workspace approval without a grant", async () => {
  await scenario("close")
}, 20000)
