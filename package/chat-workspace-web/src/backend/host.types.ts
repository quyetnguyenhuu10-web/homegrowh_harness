export type ActiveControl = { sendId: string; requested: boolean; phase: "preflight" | "native";
  /** Original Send admission clock, before model/config preflight latency. */
  sendStartedAtMs?: number;
  /** Send-local snapshot, independent of later UI/persisted selection changes. */
  modelSelection?: Readonly<{ model_id: string; reasoning_effort?: string }>;
  /** Only native model_response_started proves a token/tool call was received. */
  modelResponded?: boolean;
  /** Set only by the native Session terminal event, never Request/tool completion. */
  ended?: boolean;
  /** Optional diagnostic clock; never a lifecycle/completion signal. */
  trace?: (stage: string) => void;
  /** Backend marked an unaccepted user event before EOF checkpoint. */
  unacceptedMarked?: boolean;
  cancelBeforeNative: AbortController; cancel?: () => Promise<void>;
  pauseState?: "pausing" | "paused" | "resuming";
  pause?: () => Promise<void>; resume?: () => Promise<void>;
  enqueueUserMessage?: (inputId: string, content: string) => Promise<unknown>;
  ready: Promise<void>; resolveReady(): void }

/** Host owns the external protocol type; this private contract carries it as
 * a parameter without depending on a runtime Public entry. */
export type WorkspaceApproval<Approval> = {
  approval: Approval; rowId: string; resolve(allow: boolean): void
  signal: AbortSignal; abort(this: void): void
}
export type ExtensionApproval<Approval> = {
  approval: Approval; resolve(allow: boolean): void
  signal: AbortSignal; abort(this: void): void
}
