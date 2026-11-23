import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises"
import { backup, DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { createConversationStore } from "@hh/conversation-store"
import { isDeepStrictEqual } from "node:util"
import { createToolEventDispatcher } from "@hh/desktop-event-dispatcher"
import { createSessionApi, type SessionControl, type SessionOptions } from "@hh/desktop-session"
import { invokeSessionRuntime } from "@hh/session-runtime-v2"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { createCatalog, type FlatConversationOwner } from "./backend/catalog.js"
import type { DesktopConfig } from "./backend/config.contract.js"
import { tokenProfile } from "./backend/config.js"
import { assetPath, storeAttachmentBytes } from "./backend/attachment_store.js"
import { checkSendImages, imageUploadPolicy, readImageAsset } from "./backend/image_assets.js"
export { readRootConfig } from "./backend/config.js"
import { createRootToolExecutionBridge } from "./backend/root_tool_execution_bridge.js"
import { sessionCurrentFromInput } from "./backend/session_current_from_input.js"
import { ownedSessionEvent } from "./backend/session_event_owner.js"
import { createRootEventStream } from "./root_event_stream.js"
import { openRootHttp, rootJson, type RootListener } from "./root_http.js"
import type { RootConversation, RootEvent } from "./root_api_wire.contract.js"

type StaticConfig = NonNullable<SessionOptions["prepared_static_config"]>
type RootModel = {
  provider: string
  profile: { vendor: string; endpoint: string }
  staticConfig: Omit<StaticConfig, "protocol" | "runtime"> & {
    protocol: Omit<StaticConfig["protocol"], "registry_path">
    runtime: Omit<StaticConfig["runtime"], "runtime_path">
  }
}

type Run = {
  sendId: string
  stop: AbortController
  control?: SessionControl
  runtimes: Map<string, number | bigint>
  inputs: Map<string, { text: string; included: boolean }>
  done: Promise<void>
}
type ToolRequest = Extract<RootEvent, { kind: "tool_request" }>
type WaitingTool = {
  request: ToolRequest
  resolve(packet: unknown): void
}

type RootConfig = Pick<DesktopConfig, "databaseRoot" | "catalogDbPath" | "runtimePath"
  | "protocolPath" | "nativeExecutable">

const fault = (operation: string, type: string, message: string): HHError =>
  ({ source: "root", operation, type, message, data: [], causes: [] })
const error = (operation: string, message: string, data: unknown[] = []): HHError =>
  ({ source: "root", operation, type: "validation_error", message, data, causes: [] })
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value)
const presentation = ({ id, title }: FlatConversationOwner): RootConversation => ({ id, title })
const fivePartCoordinates = ["conversationId", "sendId", "turnId", "toolIndex", "toolCallId"] as const

export async function openRootBackend(config: RootConfig, listener: RootListener) {
  const { databaseRoot, catalogDbPath, runtimePath, protocolPath, nativeExecutable } = config
  const catalog = createCatalog({ error, normalizeError: normalize_error })
  const table = new Map((await catalog.readFlatCatalog(databaseRoot, catalogDbPath))
    .map(owner => [owner.id, owner]))
  const protocols: unknown = JSON.parse(await readFile(protocolPath, "utf8"))
  const document: unknown = JSON.parse(await readFile(
    new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const database = createConversationStore()
  const registry: SessionOptions["registry"] = {
    async resolve(capability) {
      if (capability === "database.events") return { value: database, error: null }
      return { value: null, error: fault("resolve", "not_found", "Unknown Root runtime capability") }
    },
  }
  const active = new Map<string, Run>()
  const residentRuntimes = new Map<string, { conversationId: string; id: number | bigint }>()
  const deleting = new Set<string>()
  const previousSends = new Map<string, string>()
  const pendingTools = new Map<string, WaitingTool>()
  const toolReceipts = new Map<string, string>()
  const stream = createRootEventStream(rootJson)
  let handoffSequence = 0n
  let closing = false

  const ownerFor = (value: unknown): FlatConversationOwner => {
    if (!id(value)) throw fault("conversation", "validation_error", "Invalid conversation ID")
    const owner = table.get(value)
    if (!owner || deleting.has(value)) throw fault("conversation", "not_found", "Conversation is unavailable")
    return owner
  }
  const locate = (conversationId: string) => {
    const owner = ownerFor(conversationId)
    return { directory: owner.directory, file: owner.databaseFile }
  }
  const report = (cause: unknown) => {
    const issue = normalize_error(cause, { source: "root", operation: "runtime" })
    process.stderr.write(rootJson(issue) + "\n")
    return issue
  }
  const dispatcher = createToolEventDispatcher({
    document, database, protocolRegistryPath: protocolPath,
    locateConversation: locate, onError: report,
  })
  const storage = async (name: string, owner: FlatConversationOwner, args: Record<string, unknown> = {}) => {
    const result = await database.invoke(name, {
      ...args, directory: owner.directory, file: owner.databaseFile, protocol_registry_path: protocolPath,
    })
    if (result.error) throw result.error
    return result.value
  }

  const bridge = createRootToolExecutionBridge({
    nativeExecutable,
    callWorkspace(operation, args, signal) {
      if (!id(args.conversationId) || !id(args.sendId) || !record(args.packet) || signal.aborted)
        return Promise.reject(fault("tool_request", "validation_error", "Invalid native tool request"))
      const request: ToolRequest = { kind: "tool_request", requestId: randomUUID(),
        conversationId: args.conversationId, sendId: args.sendId, operation, args }
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          pendingTools.delete(request.requestId)
          signal.removeEventListener("abort", abort)
        }
        const abort = () => {
          cleanup()
          reject(fault("tool_request", "conflict", "Native Session ended before the tool replied"))
        }
        pendingTools.set(request.requestId, { request, resolve(packet) { cleanup(); resolve(packet) } })
        signal.addEventListener("abort", abort, { once: true })
        try { stream.emit(request) }
        catch (cause) { cleanup(); reject(cause) }
      })
    },
  })

  const completeTool = (input: unknown) => {
    if (!record(input) || typeof input.requestId !== "string" || !record(input.packet))
      throw fault("tool_result", "validation_error", "Expected a routed native tool packet")
    const hash = createHash("sha256").update(rootJson(input)).digest("hex")
    const pending = pendingTools.get(input.requestId)
    if (!pending) {
      if (toolReceipts.get(input.requestId) === hash) return true
      throw fault("tool_result", "conflict", "Tool request is stale or its result changed")
    }
    const { request } = pending
    if (input.operation !== request.operation
      || fivePartCoordinates.some(key => input[key] !== request.args[key])
      || !record(request.args.packet) || input.packet.id !== request.args.packet.id)
      throw fault("tool_result", "validation_error", "Tool result does not match the pending Native call")
    const packet = input.packet
    if (packet.version !== 1 || !Array.isArray(packet.events)
      || packet.events.some(event => !record(event) || event.type === "tool_result")
      || (packet.error !== null
        ? packet.operation !== "failed" || packet.value !== null || !is_hh_error(packet.error)
        : packet.operation !== (request.operation === "executor.tool_dispatch" ? "executed" : "finished")))
      throw fault("tool_result", "validation_error", "Invalid native response envelope")
    if (packet.error === null && request.operation === "executor.tool_dispatch") {
      if (!record(packet.value) || !isDeepStrictEqual(packet.value.tool_call, request.args.packet.call)
        || !record(packet.value.result_message) || packet.value.result_message.role !== "tool"
        || packet.value.result_message.tool_call_id !== request.args.toolCallId
        || !Object.hasOwn(packet.value.result_message, "content"))
        throw fault("tool_result", "validation_error", "Original native tool call or result was changed")
    }
    toolReceipts.set(input.requestId, hash)
    if (toolReceipts.size > 2048) toolReceipts.delete(toolReceipts.keys().next().value!)
    pending.resolve(input.packet)
    return true
  }

  const modelFor = (value: unknown) => {
    if (!record(value) || !record(value.staticConfig) || !record(value.staticConfig.model)
      || !record(value.staticConfig.protocol) || !record(value.staticConfig.runtime)
      || !record(value.profile) || typeof value.provider !== "string" || !value.provider
      || typeof value.staticConfig.model.protocol_id !== "string"
      || typeof value.staticConfig.model.url !== "string"
      || typeof value.staticConfig.model.id !== "string" || !value.staticConfig.model.id
      || Object.keys(value.staticConfig.protocol).some(key => key !== "include_thinking_in_history")
      || Object.keys(value.staticConfig.runtime).some(key => key !== "session_timeout_ms"))
      throw fault("send", "validation_error", "Invalid prepared model configuration")
    let url: URL
    try { url = new URL(value.staticConfig.model.url) }
    catch { throw fault("send", "validation_error", "Invalid model endpoint") }
    // Chat is the sole model/provider configuration owner. Root validates
    // the transport URL shape but does not independently maintain a provider
    // catalog or allowlist that can disagree with the selected Chat model.
    if (url.username || url.password || url.hash
      || !["http:", "https:"].includes(url.protocol))
      throw fault("send", "validation_error", "Invalid model endpoint transport URL")
    const profile = tokenProfile(protocols, value.staticConfig.model.protocol_id, { error, object: record })
    if (!isDeepStrictEqual(value.profile, profile) || value.provider !== profile.vendor)
      throw fault("send", "validation_error", "Model profile does not match the Root protocol registry")
    const model = value as RootModel
    const staticConfig: NonNullable<SessionOptions["prepared_static_config"]> = {
      ...structuredClone(model.staticConfig),
      protocol: { ...model.staticConfig.protocol, registry_path: protocolPath },
      runtime: { ...model.staticConfig.runtime, runtime_path: runtimePath },
    }
    return { staticConfig, profile, provider: model.provider }
  }

  const send = async (input: unknown) => {
    if (closing) throw fault("send", "unavailable", "Root is shutting down")
    if (!record(input) || !record(input.request) || !id(input.request.sendId)
      || typeof input.request.text !== "string"
      || Object.keys(input).sort().join(",") !== "model,request"
      || Object.keys(input.request).some(key => !["conversationId", "sendId", "text", "images"].includes(key)))
      throw fault("send", "validation_error", "Expected a Send request and prepared model")
    const request = input.request
    const owner = ownerFor(request.conversationId)
    const sendId = input.request.sendId
    const text = input.request.text
    const rawImages = request.images
    if (rawImages !== undefined && (!Array.isArray(rawImages) || rawImages.length > 64
      || rawImages.some(image => !record(image) || typeof image.id !== "string" || !/^[a-f0-9]{64}$/.test(image.id)
        || typeof image.mime !== "string" || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mime)
        || typeof image.size !== "number" || !Number.isSafeInteger(image.size) || image.size < 1)))
      throw fault("send", "validation_error", "Invalid conversation image attachment")
    const images = rawImages as Parameters<typeof sessionCurrentFromInput>[0]["images"]
    if (images?.length) {
      try { await checkSendImages(owner.directory, images, assetPath) }
      catch (cause) { throw { ...fault("send", "validation_error", "Invalid conversation images"),
        causes: [normalize_error(cause, { source: "root", operation: "validate_images" })] } }
      ownerFor(owner.id)
    }
    const key = JSON.stringify([owner.id, sendId])
    const model = modelFor(input.model)
    const current = sessionCurrentFromInput({
      type: "send", conversationId: owner.id, id: sendId, text, images,
      items: { model_id: model.staticConfig.model.id },
    }, model.profile.vendor, value => value)
    const fingerprint = createHash("sha256").update(rootJson(input)).digest("hex")
    const previous = previousSends.get(key)
    if (previous === fingerprint) return { accepted: true, sendId }
    if (previous) throw fault("send", "conflict", "Send ID was already used with different input")
    if (active.has(owner.id)) throw fault("send", "conflict", "Conversation has an active Send")
    let finishRun!: () => void
    const done = new Promise<void>(resolve => { finishRun = resolve })
    const run: Run = { sendId, stop: new AbortController(), done, runtimes: new Map(), inputs: new Map() }
    active.set(owner.id, run)
    const buffered = dispatcher.sessionBuffer(owner.id, sendId)
    previousSends.set(key, fingerprint)
    if (previousSends.size > 8192) previousSends.delete(previousSends.keys().next().value!)
    void (async () => {
      let failure: HHError | undefined
      let responded = false
      const sendStartedAtMs = Date.now()
      let nativeEofAtMs: number | undefined
      let firstAiRowAtMs: number | undefined
      let lastNativeAtMs: number | undefined
      const runRegistry: SessionOptions["registry"] = {
        async resolve(capability) {
          if (capability !== "session.runtime") return registry.resolve(capability)
          return { value: { async invoke(name, args) {
            const result = await invokeSessionRuntime(name, args)
            if (result.error === null) {
              if (name === "open_persistent_runtime" && record(result.value)
                && (typeof result.value.runtime_id === "number" || typeof result.value.runtime_id === "bigint")) {
                const runtime = result.value.runtime_id
                run.runtimes.set(String(runtime), runtime)
                residentRuntimes.set(String(runtime), { conversationId: owner.id, id: runtime })
              }
              if (name === "release_persistent_runtime" || name === "close_runtime")
                run.runtimes.delete(String(args.runtime_id))
              if (name === "close_runtime") residentRuntimes.delete(String(args.runtime_id))
            }
            return result
          } }, error: null }
        },
      }
      let terminalFrameAttempted = false
      try {
        await dispatcher.recover(owner.id)
        const route = await bridge.start(owner.id, sendId)
        const session = createSessionApi({ registry: runRegistry, normalize_error,
          async on_user_message_request_accepted(proof) {
            const saved = run.inputs.get(proof.inputId)
            if (!saved || proof.conversationId !== owner.id || proof.sendId !== sendId)
              throw fault("session_input", "protocol_error", "Native inclusion has no matching caller input")
            if (saved.included) return
            const timestamp = Date.now()
            const target = { type: "desktop_run_id", value: sendId }
            const event = { kind: "event", sequence: ++handoffSequence, timestamp_ms: timestamp,
              source: "host_desktop", level: 2, type: "user_message",
              references: [target, { type: "input_id", value: proof.inputId }],
              data: { input_id: proof.inputId, role: "user", content: saved.text,
                model_id: model.staticConfig.model.id, provider: model.provider,
                send_started_at_ms: timestamp } }
            buffered.push(event)
            saved.included = true
            stream.emit({ conversationId: owner.id, sendId, event })
            stream.emit({ kind: "input_included", conversationId: owner.id, sendId,
              inputId: proof.inputId, turnId: String(proof.turnId) })
          },
          prepared_static_config: model.staticConfig, prepared_model_provider: model.provider,
          session_current: current,
          conversation_directory: owner.directory, conversation_db_directory: databaseRoot,
          workspace_path: owner.directory, runtime_config_path: runtimePath,
          protocol_registry_path: protocolPath, tool_execution: route,
          preflight_cancel_signal: run.stop.signal,
        })
        await session.send({
          type: "send", id: sendId, conversation_id: owner.id,
          text, images,
          items: { model_id: model.staticConfig.model.id,
            reasoning_effort: model.staticConfig.model.reasoning_effort },
        }, {
          push(...events) {
            // Restore the e07b446 invariant: the SAME owned native events,
            // including the original user's turn timestamp, feed both the
            // live Chat SSE projection and Root's durable SQLite journal.
            // Raw native frames lack desktop_run_id and cannot be trusted to
            // group user/tool/reply rows correctly on a later history read.
            const owned = events.map(event => ownedSessionEvent(
              event.source === "host_desktop" && event.type === "user_message"
                && record(event.data)
                ? { ...event, data: { ...event.data, send_started_at_ms: sendStartedAtMs } }
                : event, sendId))
            const cursor = buffered.push(...owned)
            for (const event of owned) {
              if (event.source === "sessions_v2" && event.type === "model_response_started")
                responded = true
              const at = Number(event.timestamp_ms)
              if (Number.isSafeInteger(at) && at >= sendStartedAtMs) {
                lastNativeAtMs = at
                if (firstAiRowAtMs === undefined && (
                  event.type === "tool_snapshot" || event.type === "tool_batch_snapshot"
                  || event.source === "provider" && ["content_snapshot", "reasoning_snapshot", "data"].includes(event.type)))
                  firstAiRowAtMs = at
                if (event.source === "sessions_v2"
                  && ["session_finished", "session_failed", "cancel_finished"].includes(event.type)
                  && nativeEofAtMs === undefined) nativeEofAtMs = at
              }
              stream.emit({ conversationId: owner.id, sendId, event })
            }
            return cursor
          },
        }, control => { run.control = control })
        if (!responded)
          failure = fault("send", "provider_error", "Native Session finished without a model response")
      } catch (cause) {
        failure = report(cause)
      } finally {
        bridge.finish(owner.id, sendId)
      }

      try {
        if (run.runtimes.size)
          throw fault("send", "unavailable", "Native runtime closure is unconfirmed")
        if (responded || nativeEofAtMs !== undefined) {
          // The Native Session's own EOF is an intermediate presentation
          // boundary. Publish AFTER all EventPort rows and BEFORE any SQLite
          // checkpoint. Never pass 'finalized' here: a later seal may fail.
          const ended = Math.max(sendStartedAtMs, nativeEofAtMs ?? lastNativeAtMs ?? Date.now())
          stream.emit({ kind: "native_eof", conversationId: owner.id, sendId,
            sendStartedAtMs, sessionEndedAtMs: ended,
            ...(firstAiRowAtMs !== undefined && firstAiRowAtMs <= ended
              ? { firstAiRowAtMs } : {}) })
        }
        if (failure && !responded) buffered.markFailedUserMessage(sendId)
        if (responded) {
          buffered.push({ kind: "event", sequence: ++handoffSequence, timestamp_ms: Date.now(),
            source: "root", level: 2, type: "send_handoff_ready",
            references: [{ type: "desktop_run_id", value: sendId }], data: { version: 1 } })
        }
        await dispatcher.checkpointSession(owner.id, sendId, { flush: false })
        await dispatcher.flushSession(owner.id, sendId)
        const receipt = responded ? await storage("seal_send", owner, { send_id: sendId }) : null
        const throughPosition = record(receipt) && receipt.sealed === true
          && typeof receipt.through_position === "string" ? receipt.through_position : undefined
        terminalFrameAttempted = true
        stream.emit({ kind: "send_finished", conversationId: owner.id, sendId,
          status: failure ? "failed" : "completed", ...(failure ? { error: failure } : {}),
          ...(throughPosition ? { throughPosition } : {}) })
        active.delete(owner.id)
      } catch (cause) {
        // A failed checkpoint/SQLite flush/seal is NOT a successful Send.
        // But leaving the native run in Root's active map without a terminal
        // event permanently pins Chat's executor lease and the UI stopwatch.
        // Fail closed with the original error; never forge throughPosition or
        // unlock finalized-only copy/feedback actions on missing DB proof.
        const issue = report(cause)
        if (!terminalFrameAttempted) {
          try { stream.emit({ kind: "send_finished", conversationId: owner.id,
            sendId, status: "failed", error: issue }) }
          catch (transportFailure) { report(transportFailure) }
        }
        // A failed DB seal is recoverable at the owner boundary after native
        // closure. An unconfirmed *native* runtime closure is different:
        // preserve the active lease fence until Root itself is shut down.
        // Never admit another Send on top of an unknown live C++ runtime.
        if (!run.runtimes.size) active.delete(owner.id)
      } finally {
        finishRun()
      }
    })()
    return { accepted: true, sendId }
  }

  const closeResident = async (runtime: { id: number | bigint }) => {
    const result = await invokeSessionRuntime("close_runtime", { runtime_id: runtime.id })
    if (result.error) throw result.error
    residentRuntimes.delete(String(runtime.id))
  }

  const control = async (input: unknown) => {
    if (!record(input) || !id(input.sendId))
      throw fault("control", "validation_error", "Expected a Send control command")
    const owner = ownerFor(input.conversationId)
    const run = active.get(owner.id)
    if (!run || run.sendId !== input.sendId)
      throw fault("control", "not_found", "The specified Send is not active")
    if (input.action === "cancel") {
      run.stop.abort()
      if (run.control) await run.control.cancel()
      return true
    }
    if (input.action !== "pause" && input.action !== "resume")
      throw fault("control", "validation_error", "Unsupported control action")
    if (!run.control) throw fault("control", "conflict", "Native controls are not available for this Send yet")
    await run.control[input.action]()
    return true
  }

  let http: Awaited<ReturnType<typeof openRootHttp>>
  try {
    http = await openRootHttp(listener, {
      listConversations: () => [...table.values()].filter(row => !deleting.has(row.id)).map(presentation),
      async createConversation(input) {
        if (!record(input) || Object.keys(input).some(key => key !== "id") || input.id !== undefined && !id(input.id))
          throw fault("create_conversation", "validation_error", "Expected an optional conversation ID")
        if (typeof input.id === "string" && table.has(input.id))
          throw fault("create_conversation", "conflict", "Conversation ID already exists")
        const owner = await catalog.createFlatConversation(databaseRoot, catalogDbPath, input.id as string | undefined)
        table.set(owner.id, owner)
        return presentation(owner)
      },
      readHistory(input) {
        if (!record(input)) throw fault("history", "validation_error", "Expected a conversation ID")
        return storage("read_canonical_events", ownerFor(input.conversationId))
      },
      readSendStates(input) {
        if (!record(input) || Object.keys(input).sort().join(",") !== "conversationId,sendIds"
          || !Array.isArray(input.sendIds) || input.sendIds.length > 256
          || input.sendIds.some(value => typeof value !== "string" || !value
            || value.length > 256))
          throw fault("read_send_states", "validation_error", "Invalid bounded Send seal query")
        // Only Root's canonical SQLite store can attest that a Send is
        // durably sealed. A session_finished event is NOT sufficient proof.
        return storage("read_send_states", ownerFor(input.conversationId),
          { send_ids: input.sendIds })
      },
      async renameConversation(input) {
        if (!record(input) || typeof input.title !== "string" || !input.title.trim() || input.title.length > 100)
          throw fault("rename_conversation", "validation_error", "Invalid conversation title")
        if (Object.keys(input).some(field => !["conversationId", "title", "ifTitle"].includes(field))
          || input.ifTitle !== undefined && (input.ifTitle !== "Cuộc trò chuyện mới"
            || typeof input.title !== "string" || !input.title.trim()))
          throw fault("rename_conversation", "validation_error", "Invalid conditional conversation title update")
        const owner = ownerFor(input.conversationId)
        owner.title = await catalog.renameFlatConversation(catalogDbPath, owner, input.title,
          input.ifTitle as string | undefined)
        return presentation(owner)
      },
      async deleteConversation(input) {
        if (!record(input)) throw fault("delete_conversation", "validation_error", "Expected a conversation ID")
        const owner = ownerFor(input.conversationId)
        if (active.has(owner.id)) throw fault("delete_conversation", "conflict", "Conversation has an active Send")
        await dispatcher.flush(owner.id)
        if (active.has(owner.id) || deleting.has(owner.id))
          throw fault("delete_conversation", "conflict", "Conversation changed during deletion")
        deleting.add(owner.id)
        try {
          for (const runtime of residentRuntimes.values())
            if (runtime.conversationId === owner.id) await closeResident(runtime)
          await catalog.removeFlatConversation(databaseRoot, catalogDbPath, owner)
          table.delete(owner.id)
          return { deletedId: owner.id }
        } finally { deleting.delete(owner.id) }
      },
      send, control,
      async enqueueInput(input) {
        if (!record(input) || !id(input.sendId) || typeof input.inputId !== "string" || !input.inputId
          || Buffer.byteLength(input.inputId) > 256 || input.inputId.includes("\0")
          || typeof input.text !== "string" || !input.text.trim()
          || Buffer.byteLength(input.text) > 65536 || input.text.includes("\0"))
          throw fault("session_input", "validation_error", "Invalid input identity or text")
        const owner = ownerFor(input.conversationId)
        const run = active.get(owner.id)
        if (!run || run.sendId !== input.sendId || run.stop.signal.aborted || !run.control)
          throw fault("session_input", "not_found", "Native Session is not accepting input")
        const prior = run.inputs.get(input.inputId)
        if (prior && prior.text !== input.text)
          throw fault("session_input", "conflict", "Input ID already has different text")
        if (!prior) run.inputs.set(input.inputId, { text: input.text, included: false })
        return run.control.enqueueUserMessage(input.inputId, input.text)
      },
      async transcript(input) {
        if (!record(input) || !id(input.sendId))
          throw fault("transcript", "validation_error", "Expected a conversation and Send identity")
        const parts = typeof input.cursor === "string" ? /^([1-9]\d{0,18}):(0|[1-9]\d{0,15})$/.exec(input.cursor) : null
        if (input.cursor !== undefined && (!parts || BigInt(parts[1]!) > 9223372036854775807n
          || !Number.isSafeInteger(Number(parts[2]))))
          throw fault("transcript", "validation_error", "Invalid transcript cursor")
        const page = await storage("read_send_raw_page", ownerFor(input.conversationId), {
          send_id: input.sendId, limit: 32,
          ...(parts ? { after_row_position: BigInt(parts[1]!), after_char_offset: Number(parts[2]) } : {}),
        })
        if (!record(page) || typeof page.text !== "string" || typeof page.has_more !== "boolean"
          || page.has_more && (typeof page.next_cursor !== "string" || !page.text || page.next_cursor === input.cursor))
          throw fault("transcript", "protocol_error", "SQLite returned an invalid transcript page")
        return { text: page.text, ...(page.has_more ? { nextCursor: page.next_cursor } : {}) }
      },
      async feedback(input) {
        if (!record(input) || !id(input.sendId)
          || (input.rating !== null && input.rating !== "like" && input.rating !== "dislike"))
          throw fault("feedback", "validation_error", "Invalid Send feedback")
        const changed = await storage("set_send_feedback", ownerFor(input.conversationId),
          { send_id: input.sendId, feedback: input.rating })
        if (!record(changed) || changed.feedback !== input.rating)
          throw fault("feedback", "protocol_error", "SQLite did not confirm Send feedback")
        return { rating: input.rating }
      },
      terminalOutput(input) {
        if (!record(input) || !record(input.frame))
          throw fault("terminal_output", "validation_error", "Expected a terminal frame and conversation")
        const { stream_id, cursor, terminal_id, command_id, bytes_base64, completed } = input.frame
        if (typeof stream_id !== "string" || !stream_id || stream_id.length > 256
          || typeof terminal_id !== "string" || !terminal_id || terminal_id.length > 256
          || !Number.isSafeInteger(cursor) || (cursor as number) < 1
          || !Number.isSafeInteger(command_id) || (command_id as number) < 1
          || typeof bytes_base64 !== "string" || bytes_base64.length > 720000 || typeof completed !== "boolean")
          throw fault("terminal_output", "validation_error", "Invalid terminal frame identity")
        return storage("append_terminal_delta", ownerFor(input.conversationId),
          { stream_id, cursor, terminal_id, command_id, bytes_base64, completed })
      },
      terminalHistory(input) {
        if (!record(input) || typeof input.terminal_id !== "string" || !input.terminal_id
          || input.terminal_id.length > 256 || !Number.isSafeInteger(input.command_id) || (input.command_id as number) < 1)
          throw fault("terminal_history", "validation_error", "Invalid terminal history identity")
        return storage("read_terminal_stream", ownerFor(input.conversationId),
          { terminal_id: input.terminal_id, command_id: input.command_id })
      },
      toolProgress(input) {
        if (!record(input)) throw fault("tool_progress", "validation_error", "Expected a native progress packet")
        return bridge.progress(input)
      },
      toolResult: completeTool,
      uploadImage(conversationId, request) {
        return storeAttachmentBytes(ownerFor(conversationId).directory, request, imageUploadPolicy, normalize_error)
      },
      async readImage(conversationId, imageId) {
        const { directory } = ownerFor(conversationId)
        for (const [extension, mime] of [["png", "image/png"], ["jpg", "image/jpeg"],
          ["gif", "image/gif"], ["webp", "image/webp"]] as const) {
          let info
          try { info = await lstat(assetPath(directory, imageId, extension)) }
          catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue
            throw cause
          }
          if (!info.isFile()) continue
          const bytes = await readImageAsset(directory, { id: imageId, mime, size: info.size }, assetPath)
          return { bytes, mime }
        }
        throw fault("image_read", "not_found", "Image does not belong to this conversation")
      },
      async exportDatabase(conversationId) {
        const owner = ownerFor(conversationId)
        const directory = await mkdtemp(join(databaseRoot, ".snapshot-"))
        const file = join(directory, "conversation.sqlite")
        const remove = () => rm(directory, { recursive: true, force: true })
        try {
          try { await lstat(join(owner.directory, owner.databaseFile)) }
          catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
            await storage("read_canonical_events", owner)
          }
          const database = new DatabaseSync(join(owner.directory, owner.databaseFile), { readOnly: true })
          try { await backup(database, file) }
          finally { database.close() }
          return { file, remove }
        } catch (cause) {
          await remove()
          throw cause
        }
      },
      stream: stream.subscribe,
    }, normalize_error)
  } catch (cause) {
    await bridge.close()
    await dispatcher.dispose()
    throw cause
  }
  return {
    port: http.port,
    async close() {
      if (closing) return
      closing = true
      await http.close()
      const runs = [...active.values()]
      for (const run of runs) run.stop.abort()
      await bridge.close()
      await Promise.allSettled(runs.map(run => run.control?.cancel()))
      await Promise.all(runs.map(run => run.done))
      const shutdown = await Promise.allSettled([...residentRuntimes.values()].map(closeResident))
      for (const result of shutdown) if (result.status === "rejected") report(result.reason)
      await dispatcher.dispose()
    },
  }
}
