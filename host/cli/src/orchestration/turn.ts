import type { HHError } from "@hh/plugin-loader";
import type { SessionApi, SessionConfig, SessionConnectionApi, RequestStatus } from "../domain/session.js";
import type { RuntimeEvent } from "../runtime.js";
import { RuntimeActivity } from "./activity.js";
import { capture, combined, hostError } from "../support.js";

export type NativeContextWindow = {
  used: number | bigint;
  limit: number | bigint;
  checkpointExact?: boolean;
};

function nativeContext(value: unknown): NativeContextWindow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const used = item.context_usage;
  const limit = item.context_limit;
  if ((typeof used !== "number" && typeof used !== "bigint")
    || (typeof limit !== "number" && typeof limit !== "bigint")) return null;
  return {
    used,
    limit,
    ...(typeof item.checkpoint_exact === "boolean" ? { checkpointExact: item.checkpoint_exact } : {}),
  };
}

function cancellationAbort(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.message === "string" && item.message.toLowerCase().includes("callback aborted")) return true;
  if (Array.isArray(item.data)) {
    for (const entry of item.data) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const data = entry as Record<string, unknown>;
      if (data.category === "libcurl" && Number(data.code) === 42) return true;
      if (data.category === "cpr" && Number(data.code) === 25) return true;
    }
  }
  if (Array.isArray(item.causes)) return item.causes.some(cancellationAbort);
  return false;
}

function cancelledRequestFailure(event: RuntimeEvent, cancelled: boolean): boolean {
  if (!cancelled || event.type !== "request_failed") return false;
  const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : null;
  return cancellationAbort(data?.error);
}

export async function driveSession(connection: SessionConnectionApi, config: SessionConfig,
  activity: RuntimeActivity, signal?: AbortSignal, applyAccess = true, registered?: () => Promise<void>,
  onContext?: (value: NativeContextWindow) => void, shouldStop: () => boolean = () => false) {
  await connection.command("register_session", config, applyAccess);
  await registered?.();
  while (!signal?.aborted && !shouldStop()) {
    const declared = await connection.command("declare_request");
    if (shouldStop()) return;
    const declaredContext = nativeContext(declared.result);
    if (declaredContext) onContext?.(declaredContext);
    await connection.command("start_request");
    if (shouldStop()) return;
    while (!signal?.aborted && !shouldStop()) {
      activity.check();
      const version = activity.version;
      const statusResult = await connection.command("request_status");
      if (shouldStop()) return;
      const status = statusResult.result as RequestStatus;
      const statusContext = nativeContext(statusResult.result);
      if (statusContext) onContext?.(statusContext);
      if (signal?.aborted || shouldStop()) return;
      if (status.next_tool?.ready) {
        const approved = await connection.command("approve_tool", status.turn_id, status.next_tool.tool_index);
        if (shouldStop()) return;
        const approvedContext = nativeContext(approved.result);
        if (approvedContext) onContext?.(approvedContext);
        continue;
      }
      if (status.model_finished && status.tools_completed === status.tools_seen) {
        const result = await connection.command("complete_request", status.turn_id);
        if (result.state === "finished") return;
        break;
      }
      await activity.wait(version, signal);
      if (shouldStop()) return;
    }
  }
}

export async function runSessionTurn(options: {
  session: SessionApi; config: SessionConfig; signal?: AbortSignal;
  onEvent(event: RuntimeEvent): void; finish(): Promise<void>;
  event(event: RuntimeEvent): void; error(error: HHError): void; registered?: () => Promise<void>;
  context?(value: NativeContextWindow): void;
  sessionClose?(close: () => Promise<void>): void;
  applyAccess?: boolean;
}) {
  const errors: HHError[] = [];
  let connection: SessionConnectionApi | undefined;
  let reader: Promise<void> | undefined;
  let closing = false;
  let closeTransport: Promise<void> | undefined;
  let cancellation: Promise<void> | undefined;
  let cancellationRequested = false;
  let closeDone!: () => void;
  const closed = new Promise<void>(resolve => { closeDone = resolve; });
  const activity = new RuntimeActivity();
  let received = 0;
  let finalized = -1;
  let finalizing: Promise<void> | undefined;
  const record = (cause: unknown) => {
    if ((options.signal?.aborted || cancellationRequested) && cancellationAbort(cause)) return;
    const error = capture(cause, "session_turn");
    errors.push(error);
    options.error(error);
  };
  const transport = () => closeTransport ??= (async () => { if (connection) await connection.close(); })();
  const finalize = async () => {
    if (finalizing) await finalizing;
    if (finalized === received) return;
    finalized = received;
    finalizing = (async () => { try { await options.finish(); } catch (cause) { record(cause); } })();
    await finalizing;
    finalizing = undefined;
  };
  const cancel = () => cancellation ??= (async () => {
    cancellationRequested = true;
    await finalize(); // Preserve received tail before initiating native close.
    closing = true;
    // Runtime marks its close token before queuing this command, interrupting
    // an active request while retaining the real close_session lifecycle.
    try { await connection?.closeSession?.(); } catch (cause) { record(cause); }
    try { await transport(); } catch (cause) { record(cause); }
    closeDone();
  })();
  try {
    if (!options.signal?.aborted) {
      connection = await options.session.open(options.config.settings_path);
      if (!options.signal?.aborted) {
        reader = (async () => {
          try {
            for (;;) {
              const raw = await connection!.readEvent();
              if (raw === null) {
                if (!closing) {
                  const error = hostError("host_cli", "read_events", "protocol_error", "Runtime event stream reached EOF");
                  record(error); activity.fail(error); void cancel();
                }
                return;
              }
              const event = await connection!.parseEvent(raw);
              ++received;
              if (cancelledRequestFailure(event, Boolean(options.signal?.aborted) || cancellationRequested)) continue;
              try { options.onEvent(event); } catch (cause) { record(cause); }
              activity.event(event);
              try { options.event(event); } catch (cause) { record(cause); }
            }
          } catch (cause) { if (!closing) { record(cause); activity.fail(cause); void cancel(); } }
        })();
        options.signal?.addEventListener("abort", cancel, { once: true });
        options.sessionClose?.(cancel);
        try { await Promise.race([
          driveSession(connection, options.config, activity, undefined,
            options.applyAccess ?? true, options.registered, options.context, () => cancellationRequested),
          closed,
        ]); }
        catch (cause) {
          if (!options.signal?.aborted) {
            record(cause);
            // A control-path failure means this request can no longer progress
            // to/through the provider. Cancel the native request/session rather
            // than falling through to normal close semantics.
            await cancel();
          }
        }
      }
    }
  } catch (cause) {
    record(cause);
    // Startup/open failures also terminate the host-side request immediately.
    // cancel() is safe with no connection and still finalizes received state.
    await cancel();
  }
  finally {
    options.signal?.removeEventListener("abort", cancel);
    if (cancellation) await cancellation;
    else {
      await finalize();
      if (connection) {
        closing = true;
        try { if (!options.signal?.aborted) await connection.closeSession?.(); } catch (cause) { record(cause); }
        try { await transport(); } catch (cause) { record(cause); }
      }
    }
    await reader;
    // Events already in transport when cancellation began may contain a final tail.
    if (reader) await finalize();
  }
  const failure = combined(errors, "session_turn");
  if (failure) throw failure;
}
