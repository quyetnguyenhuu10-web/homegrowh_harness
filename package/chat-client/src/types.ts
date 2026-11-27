/** Client-facing structural views, NOT a Session/IPC/on-disk schema.
 * Callers validate/translate their authoritative protocol at the adapter boundary. */
export type ClientError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: ClientError[] }
export type ImageAttachment = { id: string; mime: string; size: number; kind?: "image" }
export type McpMention = { serverId: string; name: string }
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown>;
  conversationId?: string; images?: ImageAttachment[]; mcpMentions?: McpMention[] }
export type RecoverableSend = { id: string; conversationId: string; text: string;
  images?: ImageAttachment[]; mcpMentions?: McpMention[] }
export type RecoveryStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void }
export type SendRequest =
  | { method: "open"; conversationId: string; viewId: string }
  | { method: "send"; input: ChatInput }
  | { method: "cancel"; conversationId: string }
  | { method: "queue_draft"; input: { id: string; conversationId: string; text: string } }
export type Lifecycle = { status: "running" | "completed" | "failed"; startedAtMs: number; finishedAtMs?: number }
export type FileUndoResult = { path: string; ok: boolean; error: { message: string } | null;
  note: string; replace_attempted: boolean; at: number; editIndex?: number }
export type ClientRow = { activeSessionId?: string; sendId?: string } & (
  | { type: "error"; id: string; sendId: string; error: ClientError }
  | { type: "session_duration"; id: string; sendId: string;
      firstAiRowAtMs: number; sessionEndedAtMs: number }
  | { type: "user"; id?: string; inputId?: string; content: string; images?: ImageAttachment[];
      timestampMs?: number; firstAiRowAtMs?: number; sessionEndedAtMs?: number }
  | { type: "generated_image"; id?: string; images: ImageAttachment[]; status?: "running" | "generating" | "completed" | "failed" }
  | { type: "reply"; id?: string; content: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { type: "thinking"; id?: string; content: string; streamId?: string; seconds?: number; lifecycle?: Lifecycle;
      tokenStream?: { ownerId: string; frame: number } }
  | { type: "tool"; id?: string; name: string; payload: Record<string, unknown>; callId?: string; lifecycle?: Lifecycle }
  | { type: "file_changes"; id: string; conversationId: string; sendId: string;
      files: { path: string; additions: number; deletions: number; edits: number }[]; additions: number; deletions: number;
      undo: { status: "idle" | "running" | "settled" | "completed"; remaining: number; history: FileUndoResult[];
        attempts: { id: string; startedAt: number; finishedAt?: number;
          status: "running" | "settled" | "completed"; results: FileUndoResult[] }[] } })
export type PageResponse = { requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean; rejected?: boolean }
export type ClientMutation =
  | { type: "append" | "prepend"; items: readonly ClientRow[] }
  | { type: "update"; id: string; item: ClientRow }
  | { type: "trim_start" | "trim_end"; count: number } | { type: "clear" }
export type Banner = { type: "error_banner"; summary: string; raw: string; status: "error" | "warning" | "waring" | "success" }
export type ClientChange = ClientMutation
  | { type: "append" | "prepend"; items: readonly ClientRow[]; response?: PageResponse }
  | { type: "batch"; mutations: readonly ClientMutation[]; direction?: "older" | "newer"; response?: PageResponse }
  | { type: "error_banner"; item: Banner }
/** The one caller-owned viewport, not another authoritative history store.
 * append/prepend/batch reconcile stable IDs; updates never insert missing rows. */
export type ClientRenderBuffer = {
  snapshot(): readonly ClientRow[]
  push(item: ClientRow | Banner): void
  append(items: readonly ClientRow[], response?: PageResponse): void
  prepend(items: readonly ClientRow[], response?: PageResponse): void
  update(id: string, item: ClientRow): boolean
  trimStart(count: number): void
  trimEnd(count: number): void
  batch(mutations: readonly ClientMutation[], direction?: "older" | "newer", response?: PageResponse): void
  /** Optional for legacy consumers; production keeps its own keyed, incremental snapshot. */
  reconcileSnapshot?(next: readonly ClientRow[], direction?: "older" | "newer", response?: PageResponse): void
  clear(): void
}
export type ClientCancellation = { type: "send_lifecycle"; conversationId: string; sendId: string;
  occurrenceId: string; timestampMs: number; phase: "pre_native" | "native" | "post_native";
  trigger: string; operation: string; activity: string; activeRequestId?: string; cancelId: string; requestId?: string; commandId?: string } & (
    | { kind: "send_cancel_requested"; error?: ClientError }
    | { kind: "send_cancel_failed"; stage: "submission" | "settlement"; error: ClientError }
    | { kind: "send_cancel_confirmed"; stage: "submission" | "settlement"; proof: "native_cancel_receipt" | "no_native_session" })
export type Activity = { conversationId: string; sendId: string; status: "running" | "completed" | "failed";
  retractUserMessage?: true; startedAtMs?: number; prompt?: string; pauseState?: "pausing" | "paused" | "resuming";
  /** Live UI has ended; status remains the authoritative recovery/admission receipt. */
  presentationEnded?: true; finalizing?: { startedAtMs?: number; endedAtMs?: number }; cancelLifecycle?: ClientCancellation }
export type ContextUsage = { used: number; limit: number }
export type PersistenceIssue = { pending: number; failure: ClientError }
export type ClientEvent =
  | { type: "render"; conversationId: string; viewId: string; change: ClientChange }
  | { type: "activity"; activity: Activity }
  | { type: "context_usage"; conversationId: string; usage: ContextUsage }
  | { type: "persistence"; conversationId: string; issue: PersistenceIssue | null }
  | { type: "status"; conversationId: string; text: string }
  | { type: "catalog" }
  | { type: "resync_required" }
  /** Uninterpreted application events pass through resync without acquiring domain ownership. */
  | { type: "image_send_rejected" | "file_undo_result" | "file_undo_finished" | "draft_queue" | "draft_confirmed"
      | "model_catalog" | "mcp_catalog" | "workspace_access_requested" | "workspace_access_resolved"
      | "extension_deploy_requested" | "extension_deploy_resolved" | "error" }
export type ClientSnapshot = { conversationId: string; viewId: string; atTail: boolean;
  hasOlder?: boolean; hasNewer?: boolean;
  rows: ClientRow[]; activities: Activity[]; usage?: ContextUsage; persistenceIssue?: PersistenceIssue | null }
/** The resync coordinator only watches identities during an in-flight HTTP read.
 * It does not own the caller's rows, UI error model, catalog or status fields.
 * The full ClientEvent/ClientSnapshot contracts still belong to ClientState. */
export type ResyncRowIdentity = { id?: string }
export type ResyncMutationIdentity =
  | { type: "update"; id: string }
  | { type: "append" | "prepend"; items: readonly ResyncRowIdentity[] }
  | { type: "clear" | "trim_start" | "trim_end" }
export type ResyncChangeIdentity = ResyncMutationIdentity
  | { type: "batch"; mutations: readonly ResyncMutationIdentity[] }
  | { type: "error_banner" }
/** Optional fields reflect unrelated application event variants; when present,
 * tracked payloads must retain the exact identity fields that resync reads. */
export type ResyncTrackedEvent = {
  type: string
  conversationId?: string
  viewId?: string
  change?: ResyncChangeIdentity
  activity?: { conversationId: string; sendId: string } | string
}
export type ResyncSnapshotIdentity = { conversationId: string; viewId: string }
export type NavigationPort = { open(conversationId: string | null, repositoryPath: string | null): void }
export type ActivityPort = { observe(event: Activity): void; forget(conversationId: string): void }
export type UsagePort = { set(value: { used: number | null; limit: number }): void }
/** Caller-facing catch-up evidence, independent of the resync implementation. */
export type ResyncChanges = {
  /** SSE rows received while the DB snapshot was being read are newer from
   * the UI's perspective. Never overwrite them with the HTTP response. */
  rows: ReadonlySet<string>
  structural: boolean
  activities: ReadonlySet<string>
  status: boolean
  persistence?: boolean
  usage: boolean
  catalog: boolean
}
/** Caller-owned capabilities consumed by the Send owner. */
export type SendDispatch = {
  current(): { owner: string; viewId: string } | null
  running(owner: string): { sendId: string } | null
  isRunning(owner: string): boolean
  optimistic(owner: string, input: ChatInput): () => void
  optimisticCancel(owner: string, sendId: string): () => void
  request(request: SendRequest): Promise<unknown>
  waitAccess(owner: string): Promise<void> | undefined
  status(text: string): void
  clearStatus(owner: string, viewId: string): void
  onNewSend(owner: string): void
  /** Synchronous durable-snapshot boundary; the editor may now clear only this input. */
  onPrepared?(): void
  report(cause: unknown): void
}
export type ClientStateOptions<B extends ClientRenderBuffer, N extends NavigationPort,
  A extends ActivityPort, U extends UsagePort> = {
  createRenderBuffer(): B
  navigation: N; activity: A; contextUsage: U
  isRow(value: unknown): value is ClientRow
  maxRenderRows: number
  now?(): number
  error?(operation: string, message: string, data?: unknown[]): ClientError
}

/** One application-level durable Send owner, shareable by multiple viewports. */
export type ChatSendOwner = {
  dispatch(input: ChatInput, deps: SendDispatch): boolean | Promise<boolean>
  begin(input: ChatInput & { conversationId: string }): void
  markDispatched(conversationId: string, id: string): void
  rejected(id: string, conversationId?: string): void
  wasFailed(id: string, conversationId?: string): boolean
  terminal(conversationId: string, id: string, status: "completed" | "failed", retractUserMessage?: boolean): void
  recoverOrphans(conversationId: string, activeSendIds: ReadonlySet<string>): void
  forgetConversation(conversationId: string): void
}
