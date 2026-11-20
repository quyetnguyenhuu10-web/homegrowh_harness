/** Local structural contracts: implementation composes imported public libraries. */
export type JsonValue = null | string | boolean | number | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }
export type OrderedEnvelope = Readonly<{
  streamId: string
  streamEpoch: string
  sequence: string
  messageId: string
  bodyHash: string
  body: JsonValue
}>
export type JournalDirection =
  | "app_to_gateway" | "gateway_to_backend" | "backend_to_gateway" | "gateway_to_app"
export type IncomingReceipt = Readonly<{
  direction: JournalDirection
  streamId: string
  streamEpoch: string
  sequence: string
  messageId: string
  bodyJson: string
  bodyHash: string
  state: "staged" | "processing" | "applied" | "rejected"
  resultJson: string | null
}>

/** Supplied only by a trusted/authenticated routing owner, never from a wire body. */
export type GatewayRoute = Readonly<{
  userId: string
  conversationId: string
  backendId: string
  clientId: string
  streamEpoch: string
  /** Assigned by authenticated scheduler/router, NEVER accepted from client JSON. */
  priorityLane?: "stop" | "intervention" | "pause" | "start"
}>

/** Text-only V0 Send: no images, mentions, extra model options or caller-owned routing. */
export type ClientSendInput = Readonly<{
  type: "send"
  id: string
  conversationId: string
  text: string
  items: Readonly<{ model_id: string; access: string }>
}>

/** Native text-only intervention input; not a submitted Session Send. */
export type ClientDraftInput = Readonly<{
  id: string
  conversationId: string
  text: string
}>

export type ClientCommand =
  | Readonly<{ method: "edit_draft"; conversationId: string; draftId: string; text: string }>
  | Readonly<{ method: "queue_draft"; conversationId: string; input: ClientDraftInput }>
  | Readonly<{ method: "remove_draft"; conversationId: string; draftId: string }>
  | Readonly<{ method: "confirm_draft"; conversationId: string; draftId: string }>
  | Readonly<{ method: "pause"; conversationId: string; sendId: string }>
  | Readonly<{ method: "cancel"; conversationId: string }>
  | Readonly<{ method: "send"; conversationId: string; input: ClientSendInput }>

export type BackendCommand = ClientCommand & Readonly<{ requestId: string }>

/** Exact six-field backend error; nested original causes must not be flattened. */
export type BackendHHError = Readonly<{
  source: string
  operation: string
  type: string
  message: string
  data: readonly unknown[]
  causes: readonly BackendHHError[]
}>

/** Trusted composition callback; default Gateway behavior leaves throws unresolved. */
export type BackendFailureClassification =
  | Readonly<{ kind: "definitive_rejection"; error: BackendHHError }>
  | Readonly<{ kind: "backend_result_error" | "unknown_outcome" | "other"; error: unknown }>

/** Backend result for an applied edit is an authoritative application receipt. */
export type EditResult =
  | Readonly<{ status: "applied"; text: string }>
  | Readonly<{ status: "rejected"; reason: string }>
export type ControlResult = Readonly<{ accepted: boolean; sendId?: string; reason?: string }>
/** Native Send admission only; an accepted receipt is never Session completion. */
export type SendResult = Readonly<{ accepted: boolean; sendId: string; reason?: string }>
export type QueueDraftResult = Readonly<{
  type: "intervention"; id: string; conversationId: string; text: string; status: "queued"
}>
export type RemoveDraftResult = Readonly<{ removed: true }>
/** Correlated native enqueue receipt ONLY; Native Request inclusion needs a source event. */
export type ConfirmDraftResult = Readonly<{
  accepted: true
  draftId: string
  confirmRequestId: string
}>

export type BackendPort = Readonly<{
  /** Optional while older control-only owner fixtures continue to use this port. */
  send?(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    input: ClientSendInput }>): Promise<SendResult>
  /** Optional to preserve pre-draft fixtures. Missing at dispatch fails closed. */
  queueDraft?(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    input: ClientDraftInput }>): Promise<QueueDraftResult>
  removeDraft?(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    draftId: string }>): Promise<RemoveDraftResult>
  confirmDraft?(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    draftId: string }>): Promise<ConfirmDraftResult>
  editDraft(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    draftId: string; text: string }>): Promise<EditResult>
  pause(request: Readonly<{ userId: string; requestId: string; conversationId: string;
    sendId: string }>): Promise<ControlResult>
  cancel(request: Readonly<{ userId: string; requestId: string;
    conversationId: string }>): Promise<ControlResult>
}>

/** Only the authenticated backend event ingress may supply this value. */
export type BackendEvent =
  | Readonly<{ type: "draft_edited"; requestId: string; draftId: string; text: string }>
  | Readonly<{ type: "session_state"; state: "running" | "pausing" | "paused"
      | "resuming" | "finalized"; requestId?: string; sendId?: string }>

export type HopDirection = JournalDirection
export type HopEnvelope = OrderedEnvelope
export type HopProgress = Readonly<{
  stage: "ready" | "gap" | "duplicate"
  cursor: string
  settled: readonly IncomingReceipt[]
  unresolved: IncomingReceipt | null
}>

export type BackendResult = Readonly<{ status: "applied" | "rejected"; result: JsonValue }>
