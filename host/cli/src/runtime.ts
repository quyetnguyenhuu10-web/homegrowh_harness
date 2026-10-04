import { PluginRegistry, type PluginHandle } from "@hh/plugin-loader"
import { resolve } from "node:path"

import {
  conversationAccess,
  historyMessages,
  latestHistorySnapshot,
  trimHistoryToTurns,
  workspaceRepositories,
} from "./runtime/conversation.js"
import { databaseEvent } from "./runtime/events.js"
import { EventPersistenceQueue } from "./runtime/persistence.js"
import {
  conversationsManifest,
  databaseFile,
  databaseManifest,
  runtimeConfigPath,
  sessionManifest,
} from "./runtime/paths.js"
import { loadPlugin, pluginCall, pluginInvoke } from "./runtime/plugin-client.js"
import { runSessionTurn, type SessionTurnState } from "./runtime/session-turn.js"
import { projectConversationTimeline, sliceTimelineWindow, timelineLogicalTurnCount, trimTimelineToTurns } from "./runtime/timeline.js"
import type {
  ChatMessage,
  ConversationAccess,
  ConversationTimelineItem,
  ConversationTimelineWindow,
  ConversationValue,
  ModelOption,
  RuntimeEvent,
  StaticSessionConfig,
  TurnHooks,
} from "./runtime/types.js"

export type { ChatMessage, ConversationAccess, ConversationTimelineItem, ConversationTimelineWindow, ModelOption, RuntimeEvent, ToolActivity, TurnHooks } from "./runtime/types.js"
export { toolActivityFromCall, toolActivityFromResultEvent } from "./runtime/tool-activity.js"

export class HarnessRuntime {
  static readonly residentTurns = 25
  static readonly residentStep = 12
  readonly workspace: string
  readonly conversationArgument: string
  readonly models: ModelOption[]
  #apiKey: string

  #session: PluginHandle
  #database: PluginHandle
  #conversations: PluginHandle
  #conversation: ConversationValue | null
  #history: unknown[] = []
  #timeline: ConversationTimelineItem[] = []
  #timelineOffset = 0
  #timelineHasOlder = false
  #timelineHasNewer = false
  #historyBoundary: number | null = null
  #persistence: EventPersistenceQueue | null = null
  #staticConfig: StaticSessionConfig | null = null
  #access: ConversationAccess | null = null
  #modelId: string | null = null
  #permissionApplied = false

  private constructor(
    workspace: string,
    conversationArgument: string,
    apiKey: string,
    models: ModelOption[],
    session: PluginHandle,
    database: PluginHandle,
    conversations: PluginHandle,
    conversation: ConversationValue | null,
  ) {
    this.workspace = workspace
    this.conversationArgument = conversationArgument
    this.#apiKey = apiKey
    this.models = models
    this.#session = session
    this.#database = database
    this.#conversations = conversations
    this.#conversation = conversation
  }

  static async open(workspace: string, conversationArgument: string, apiKey: string) {
    const registry = new PluginRegistry()
    const [session, database, conversations] = await Promise.all([
      loadPlugin(registry, sessionManifest),
      loadPlugin(registry, databaseManifest),
      loadPlugin(registry, conversationsManifest),
    ])
    const models = await pluginCall<ModelOption[]>(session, "list_models", runtimeConfigPath)
    const conversation = conversationArgument === "new"
      ? null
      : await pluginCall<ConversationValue>(conversations, "get_conversation", conversationArgument)
    const runtime = new HarnessRuntime(workspace, conversationArgument, apiKey, models, session, database, conversations, conversation)
    if (conversation !== null) {
      await pluginCall(conversations, "set_active_conversation", conversation.conversation_id)
      runtime.#access = conversationAccess(workspace, conversation)
      await runtime.#restoreConversationState()
    }
    return runtime
  }

  get conversationId() { return this.#conversation?.conversation_id ?? null }
  get access() { return this.#access }
  get modelId() { return this.#modelId }
  get messages() { return historyMessages(this.#history) }
  get timeline() { return this.#timeline }
  get timelineWindow(): ConversationTimelineWindow {
    return {
      items: this.#timeline,
      offset: this.#timelineOffset,
      hasOlder: this.#timelineHasOlder,
      hasNewer: this.#timelineHasNewer,
    }
  }

  async #readEventPage(beforeRowPosition?: number, limit = 512) {
    if (!this.#conversation) return { events: [] as RuntimeEvent[], has_older: false }
    return pluginInvoke<{ events: RuntimeEvent[]; has_older: boolean }>(
      this.#database,
      "read_event_page",
      {
        directory: this.#conversation.db_path,
        file: databaseFile,
        ...(beforeRowPosition === undefined ? {} : { before_row_position: beforeRowPosition }),
        limit,
      },
    )
  }

  async #captureHistoryBoundary() {
    const page = await this.#readEventPage(undefined, 1)
    const last = page.events[page.events.length - 1]?.row_position
    this.#historyBoundary = last === undefined ? 1 : Number(last) + 1
  }

  #resetPersistence() {
    this.#persistence = new EventPersistenceQueue(async (events) => {
      if (!this.#conversation) return
      await pluginInvoke(this.#database, "append_batch", {
        directory: this.#conversation.db_path,
        file: databaseFile,
        events: events.map(databaseEvent),
      })
    })
  }

  async #latestHistorySnapshot() {
    let beforeRowPosition = this.#historyBoundary ?? undefined
    for (;;) {
      const page = await this.#readEventPage(beforeRowPosition)
      const snapshot = latestHistorySnapshot(page.events)
      if (snapshot) return snapshot
      if (!page.has_older || page.events.length === 0) return null
      const firstRow = page.events[0]?.row_position
      if (firstRow === undefined) return null
      beforeRowPosition = Number(firstRow)
    }
  }

  async #readTimelineWindow(offset: number): Promise<ConversationTimelineWindow> {
    if (!this.#conversation) return { items: [], offset: 0, hasOlder: false, hasNewer: false }
    const targetOffset = Math.max(0, offset)
    const requiredTurns = targetOffset + HarnessRuntime.residentTurns
    const events: RuntimeEvent[] = []
    let beforeRowPosition = this.#historyBoundary ?? undefined
    let hasOlder = true
    let projected: ConversationTimelineItem[] = []

    while (hasOlder) {
      const page = await this.#readEventPage(beforeRowPosition)
      if (page.events.length === 0) {
        hasOlder = false
        break
      }
      events.unshift(...page.events)
      projected = projectConversationTimeline(events)
      hasOlder = page.has_older
      const firstRow = page.events[0]?.row_position
      beforeRowPosition = firstRow === undefined ? undefined : Number(firstRow)
      if (timelineLogicalTurnCount(projected) >= requiredTurns) break
    }

    const totalTurns = timelineLogicalTurnCount(projected)
    const available = Math.max(0, totalTurns - targetOffset)
    const turnCount = Math.min(HarnessRuntime.residentTurns, available)
    return {
      items: sliceTimelineWindow(projected, targetOffset, turnCount),
      offset: targetOffset,
      hasOlder: hasOlder || totalTurns > targetOffset + turnCount,
      hasNewer: targetOffset > 0,
    }
  }

  async loadTimelineWindow(offset: number): Promise<ConversationTimelineWindow> {
    const window = await this.#readTimelineWindow(offset)
    this.#timeline = window.items
    this.#timelineOffset = window.offset
    this.#timelineHasOlder = window.hasOlder
    this.#timelineHasNewer = window.hasNewer
    return window
  }

  async #restoreConversationState(): Promise<void> {
    if (!this.#conversation || !this.#access) return

    await this.#captureHistoryBoundary()
    this.#resetPersistence()
    const window = await this.#readTimelineWindow(0)
    const snapshot = await this.#latestHistorySnapshot()
    if (snapshot?.history) this.#history = trimHistoryToTurns(snapshot.history)
    this.#timeline = window.items
    this.#timelineOffset = window.offset
    this.#timelineHasOlder = window.hasOlder
    this.#timelineHasNewer = window.hasNewer
    if (this.#timeline.length === 0) {
      this.#timeline = trimTimelineToTurns(historyMessages(this.#history).map((message) => ({ type: "message", ...message })))
    }

    this.#staticConfig = await pluginInvoke<StaticSessionConfig>(this.#session, "map_static_config", {
      workspace_path: this.workspace,
      runtime_config_path: runtimeConfigPath,
    })
    this.#modelId = this.#staticConfig.model_id
    await pluginCall<true>(
      this.#session,
      "set_credential",
      String(this.#staticConfig.settings_path),
      this.#staticConfig.credential_signature,
      this.#apiKey,
    )
  }

  async configure(access: ConversationAccess, modelId: string): Promise<ConversationTimelineItem[]> {
    const accessChanged = this.#access !== null && this.#access !== access
    const creatingConversation = this.#conversation === null
    if (this.#conversation === null) {
      const storage = await pluginCall<{ conversation_db_directory: string }>(this.#conversations, "get_storage")
      const conversationId = crypto.randomUUID()
      const dbPath = resolve(storage.conversation_db_directory, conversationId)
      await pluginCall(this.#conversations, "append_conversation",
        conversationId,
        { registry_mode: "reconcile" },
        access,
        dbPath,
        [{ path: this.workspace, access }],
        [],
      )
      this.#conversation = await pluginCall<ConversationValue>(this.#conversations, "get_conversation", conversationId)
    } else {
      const { internal, external } = workspaceRepositories(this.workspace, this.#conversation)
      if (internal || external) {
        const existing = internal ?? external
        await pluginCall(this.#conversations, "delete_conversation_array",
          this.#conversation.conversation_id,
          existing!.path,
          internal ? "internal" : "external",
        )
      }
      await pluginCall(this.#conversations, "append_conversation_array",
        this.#conversation.conversation_id,
        { path: this.workspace, state: internal ? "internal" : external ? "external" : "internal", access },
      )
      this.#conversation = await pluginCall<ConversationValue>(
        this.#conversations,
        "get_conversation",
        this.#conversation.conversation_id,
      )
    }
    await pluginCall(this.#conversations, "set_active_conversation", this.#conversation.conversation_id)
    await pluginCall<true>(this.#session, "set_active_model", runtimeConfigPath, modelId)
    const staticConfig = await pluginInvoke<StaticSessionConfig>(this.#session, "map_static_config", {
      workspace_path: this.workspace,
      runtime_config_path: runtimeConfigPath,
      model_id: modelId,
    })
    await pluginCall<true>(
      this.#session,
      "set_credential",
      String(staticConfig.settings_path),
      staticConfig.credential_signature,
      this.#apiKey,
    )

    this.#access = access
    this.#staticConfig = staticConfig
    this.#modelId = staticConfig.model_id
    if (accessChanged) this.#permissionApplied = false

    // View/history state belongs to the already-open conversation session.
    // Reconfiguring permission/model must not recapture the history boundary,
    // reload DB state, or replace the live/history timelines. Only a newly
    // created conversation needs its persistence boundary initialized here.
    if (creatingConversation) {
      await this.#captureHistoryBoundary()
      this.#resetPersistence()
      this.#history = []
      this.#timeline = []
      this.#timelineOffset = 0
      this.#timelineHasOlder = false
      this.#timelineHasNewer = false
    }
    return this.#timeline
  }

  #persistEvent(event: RuntimeEvent) {
    this.#persistence?.enqueue(event)
  }

  async runTurn(message: string, turnId: string, hooks: TurnHooks): Promise<void> {
    if (!this.#conversation || !this.#staticConfig || !this.#access) {
      throw new Error("Harness runtime is not configured")
    }

    const state: SessionTurnState = {
      history: this.#history,
      permissionApplied: this.#permissionApplied,
    }
    this.#persistEvent({
      kind: "event",
      sequence: BigInt(Date.now()),
      timestamp_ms: BigInt(Date.now()),
      source: "host_cli",
      level: 2,
      type: "user_message",
      references: [{ type: "conversation_id", value: this.#conversation.conversation_id }],
      data: { id: turnId, content: message },
    })
    try {
      await runSessionTurn({
        session: this.#session,
        staticConfig: this.#staticConfig,
        conversationId: this.#conversation.conversation_id,
        message,
        hooks,
        state,
        persistEvent: (event) => this.#persistEvent(event),
      })
    } finally {
      this.#history = trimHistoryToTurns(state.history)
      this.#permissionApplied = state.permissionApplied
    }
  }
}
