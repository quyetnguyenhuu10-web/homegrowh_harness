import { deserialize, serialize } from "node:v8"
import type { HubMessage } from "../../../../../lib/message_hub/ts/hub-channel.js"
import { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "./chat_container/buffers.js"
import type { ChatContextUsage, ChatInput, ChatPageRequest, ChatRequestBuffer } from "./chat_container/types.js"
import type { TuiBootstrapInit, TuiHubConnection, TuiHubRuntime } from "./host_cli_hub.types.js"
import { isTuiBootstrapInit } from "./host_cli_hub/validate_init.js"
import { isRenderChange } from "./host_cli_hub/validate_render_change.js"
import { applyRenderChange } from "./host_cli_hub/apply_render_change.js"
import { diffRenderChange } from "./host_cli_hub/diff_render_change.js"
import { isTuiContext } from "./host_cli_hub/validate_context.js"

export type { TuiBootstrapInit, TuiHubConnection, TuiHubRuntime } from "./host_cli_hub.types.js"

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Public boundary: reject invalid frames before any UI state is mutated. */
export function parseTuiInit(value: unknown): TuiBootstrapInit {
  if (!isTuiBootstrapInit(value)) throw new Error("Invalid TUI bootstrap init payload")
  return value
}

export function applyHostRenderChange(
  buffer: ReturnType<typeof createChatRenderBuffer>, value: unknown,
): void {
  if (!isRenderChange(value)) throw new Error("Invalid render change")
  if (value.type === "error_banner") {
    applyRenderChange(buffer, value)
    return
  }
  const host = hostRenderBuffers.get(buffer) ?? createChatRenderBuffer()
  hostRenderBuffers.set(buffer, host)
  applyRenderChange(host, value)
  const mutations = diffRenderChange(buffer.snapshot(), host.snapshot(),
    value.type === "clear" || value.type === "batch"
      && value.mutations.some(mutation => mutation.type === "clear"))
  const direction = value.type === "batch" ? value.direction
    : value.type === "prepend" ? "older" : value.type === "append" ? "newer" : undefined
  const response = "response" in value ? value.response : undefined
  if (mutations.length || response)
    buffer.batch(mutations, direction, response)
}

const hostRenderBuffers = new WeakMap<ReturnType<typeof createChatRenderBuffer>,
  ReturnType<typeof createChatRenderBuffer>>()

export function parseTuiContext(value: unknown): ChatContextUsage {
  if (!isTuiContext(value)) throw new Error("Invalid context usage")
  return { used: value.used, limit: value.limit }
}

/** ChatContainer is the only owner of UI buffers and outward UI requests. */
export function createTuiHubRuntime(connection: TuiHubConnection, conversationId: string): TuiHubRuntime {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(conversationId)) throw new Error("Invalid TUI conversation ID")
  const prefix = `tui.${conversationId}`
  const host = `host.${conversationId}`
  const renderBuffer = createChatRenderBuffer()
  const activityBuffer = createChatActivityBuffer()
  const contextUsageBuffer = createChatContextUsageBuffer({ used: null, limit: 0 })
  let alive = true
  const handles = new Map<string, string>()

  const banner = (operation: string, detail: unknown) => {
    if (!alive) return
    const raw = detail instanceof Error ? `${detail.name}: ${detail.message}`
      : typeof detail === "string" ? detail : JSON.stringify(detail)
    renderBuffer.push({ type: "error_banner", summary: `TUI ${operation} failed`,
      raw: raw ?? "Unknown Message Hub error", status: "error" })
  }

  // Send/Scroll each has its own reply address. Hub receipts describe
  // transport delivery; they must not be interpreted as business responses.
  const dispatch = async (route: "send" | "page", value: unknown) => {
    if (!alive) return
    const address = `${prefix}.${route}.reply`
    try {
      await connection.send(`${host}.${route}`, serialize(value), address)
    } catch (error) { banner(route, error) }
  }

  const ordered = (route: "send" | "page") => {
    let tail = Promise.resolve()
    return (value: unknown) => {
      tail = tail.then(() => dispatch(route, value)).catch(error => banner(route, error))
    }
  }
  const sendOrdered = ordered("send")
  const pageOrdered = ordered("page")

  const inputBuffer = { push(input: ChatInput) {
    // The TUI owns the first visible row; DB will later assign its durable ID.
    // /cancel is a control request and must never be echoed as a chat message.
    if (input.text.trim() !== "/cancel")
      renderBuffer.push({ id: `pending-user-${input.id}`, type: "user",
        inputId: input.id, content: input.text })
    // /cancel is never delayed behind queued model submissions.
    if (input.text.trim() === "/cancel") void dispatch("send", input)
    else sendOrdered(input)
  } }
  const requestBuffer: ChatRequestBuffer = { push(request: ChatPageRequest) { pageOrdered(request) } }

  const receive = async (address: string, handle: string, onData: (payload: unknown) => void) => {
    for (;;) {
      if (!alive) break
      try {
        const message: HubMessage = await connection.receive(handle)
        if (!alive) break
        if (message.kind === "receipt") {
          if (message.status === "failed" || message.status === "unconfirmed")
            banner(address, { message_id: message.message_id, status: message.status })
          continue
        }
        onData(deserialize(Buffer.from(message.payload)))
      } catch (error) {
        if (alive) banner(address, error)
        // A failed read means the dedicated Hub client is no longer a usable receiver.
        break
      }
    }
  }

  const ready = (async () => {
    for (const address of ["init", "render", "activity", "context",
      "send.reply", "page.reply"]) {
      handles.set(address, await connection.register(`${prefix}.${address}`))
    }
    const registered = (address: string) => {
      const handle = handles.get(address)
      if (!handle) throw new Error(`Missing TUI Hub registration: ${address}`)
      return handle
    }
    await connection.send(`${host}.ui.ready`, serialize({ type: "ready", conversationId }))
    let init: TuiBootstrapInit
    for (;;) {
      const message = await connection.receive(registered("init"))
      if (message.kind === "receipt") {
        if (message.status === "failed" || message.status === "unconfirmed")
          throw new Error(`Init delivery receipt: ${message.status}`)
        continue
      }
      init = parseTuiInit(deserialize(Buffer.from(message.payload)))
      // ChatComposer validates its context menu synchronously on first mount.
      // At bootstrap there may be no Session usage event yet; seed the known
      // model context window before the renderer is allowed to mount.
      const activeModel = init.models.find(model => model.model_id === init.activeModelId)
      const modelLimit = activeModel?.context_limit
      contextUsageBuffer.set({ used: null,
        limit: modelLimit !== undefined && Number.isFinite(modelLimit) && modelLimit > 0
          ? modelLimit : 1 })
      break
    }
    void receive("render", registered("render"), value => {
      applyHostRenderChange(renderBuffer, value)
    })
    void receive("activity", registered("activity"), value => {
      if (!object(value) || typeof value.value !== "string") throw new Error("Invalid activity")
      activityBuffer.set(value.value)
    })
    void receive("context", registered("context"), value => contextUsageBuffer.set(parseTuiContext(value)))
    for (const route of ["send", "page"] as const)
      void receive(route, registered(`${route}.reply`), () => {})
    return init
  })()

  return {
    ready, renderBuffer, activityBuffer, contextUsageBuffer, inputBuffer, requestBuffer,
    stop() { if (!alive) return; alive = false; connection.close() },
  }
}
