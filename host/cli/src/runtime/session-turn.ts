import type { PluginHandle } from "@hh/plugin-loader"

import { RuntimeActivity } from "./events.js"
import { runtimeConfigPath } from "./paths.js"
import { pluginCall } from "./plugin-client.js"
import { ProviderResponseCollector } from "./provider-response.js"
import { projectedToolActivity } from "./tool-activity.js"
import type { CommandResult, RequestStatus, RuntimeEvent, StaticSessionConfig, TurnHooks } from "./types.js"
import { objectValue } from "./value.js"

export type SessionTurnState = {
  history: unknown[]
  permissionApplied: boolean
}

type RunSessionTurnInput = {
  session: PluginHandle
  staticConfig: StaticSessionConfig
  conversationId: string
  message: string
  hooks: TurnHooks
  state: SessionTurnState
  persistEvent: (event: RuntimeEvent) => void
}

async function eventPump(
  session: PluginHandle,
  runtimeId: number | bigint,
  hooks: TurnHooks,
  activity: RuntimeActivity,
  toolIdsByCallId: Map<string, string>,
  persistEvent: (event: RuntimeEvent) => void,
  responses: ProviderResponseCollector,
) {
  for (;;) {
    const raw = await pluginCall<unknown | null>(session, "stream_event", runtimeId)
    if (raw === null) return
    const event = await pluginCall<RuntimeEvent>(session, "parse_event", raw)
    responses.event(event)
    activity.event(event)
    hooks.event(event)
    persistEvent(event)
    if (event.source === "sessions" && event.type === "tool_delta") {
      const data = objectValue(event.data)
      if (data) projectedToolActivity(data, "pending", toolIdsByCallId)
    }
    if (event.source === "sessions" && event.type === "tool_ready") {
      const data = objectValue(event.data)
      if (data) projectedToolActivity(data, "pending", toolIdsByCallId)
    }
    if (event.level >= 4) hooks.error(event.data)
  }
}

export async function runSessionTurn(input: RunSessionTurnInput): Promise<void> {
  const opened = await pluginCall<{ runtime_id: number | bigint }>(input.session, "open_runtime", runtimeConfigPath)
  const runtimeId = opened.runtime_id
  const activity = new RuntimeActivity()
  const responses = new ProviderResponseCollector()
  const toolIdsByCallId = new Map<string, string>()
  const pump = eventPump(
    input.session,
    runtimeId,
    input.hooks,
    activity,
    toolIdsByCallId,
    input.persistEvent,
    responses,
  ).catch((error) => {
    activity.fail(error)
    throw error
  })
  void pump.catch(() => {})
  let nextCommandId = 1n
  const command = <T = CommandResult>(name: string, ...args: unknown[]) =>
    pluginCall<T>(input.session, name, runtimeId, nextCommandId++, ...args)

  try {
    const config = {
      ...input.staticConfig,
      history: input.state.history,
      session_current: { messages: [{ role: "user", content: input.message }] },
    }
    let state = (await command<CommandResult>("register_session", config, !input.state.permissionApplied)).state
    input.state.permissionApplied = true

    while (state !== "finished") {
      if (state === "request") {
        await command("declare_request")
        state = (await command<CommandResult>("start_request")).state
        continue
      }
      if (state !== "streaming") throw new Error(`Unexpected Session state: ${state}`)

      const version = activity.version
      const statusResult = await command<CommandResult>("request_status")
      const status = statusResult.result as RequestStatus
      if (status.next_tool?.ready) {
        const data = {
          turn_id: status.turn_id,
          tool_index: status.next_tool.tool_index,
          tool_call: status.next_tool.tool_call,
        }
        const active = projectedToolActivity(data, "running", toolIdsByCallId)
        if (active) input.hooks.tool(active)
        try {
          await command("approve_tool", status.turn_id, status.next_tool.tool_index)
        } catch (error) {
          if (active) {
            input.hooks.tool({
              ...active,
              status: "error",
              error: error instanceof Error ? error.message : JSON.stringify(error),
              rawError: error,
            })
          }
          throw error
        }
      } else if (status.model_finished && BigInt(status.tools_completed) === BigInt(status.tools_seen)) {
        state = (await command<CommandResult>("complete_request", status.turn_id)).state
      } else {
        await activity.wait(version)
      }
    }

    const closed = await command<CommandResult>("close")
    const closeResult = objectValue(closed.result)
    if (!Array.isArray(closeResult?.history)) throw new Error("Session close did not return history")
    input.state.history = closeResult.history
    const assistant = responses.finalAssistantMessage()
    if (assistant) {
      const last = objectValue(input.state.history[input.state.history.length - 1])
      const duplicate = last?.role === "assistant"
        && last.content === assistant.content
        && last.reasoning_content === assistant.reasoning_content
      if (!duplicate) input.state.history.push(assistant)
    }
    input.persistEvent({
      kind: "event",
      sequence: BigInt(Date.now()),
      timestamp_ms: BigInt(Date.now()),
      source: "host_cli",
      level: 2,
      type: "history_snapshot",
      references: [{ type: "conversation_id", value: input.conversationId }],
      data: { history: input.state.history, model_id: input.staticConfig.model_id },
    })
  } finally {
    try {
      await pluginCall(input.session, "close_runtime", runtimeId)
    } finally {
      await pump.catch(() => {})
    }
  }
}
