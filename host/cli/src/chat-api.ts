import type { ConversationApi } from "./lib/conversation-api.js";
import type { DatabaseApi } from "./lib/database-api.js";
import type { SendApi } from "./send-api.js";
import type { SessionApi } from "./domain/session.js";
import { ChatWorkspace } from "./stream/workspace.js";
import { runSessionTurn } from "./orchestration/turn.js";
import { capture, combined } from "./support.js";
import type { HHError } from "@hh/plugin-loader";

export function createChatApi(conversation: ConversationApi, database: DatabaseApi, send: SendApi, session: SessionApi) {
  const current = conversation.currentConversation();
  let report: (error: unknown) => void = () => {};
  const workspace = new ChatWorkspace(
    (before, after) => database.page(current.db_path, current.db_file, before, 120, after),
    event => database.appendEvent(current.db_path, current.db_file, event),
    error => report(error),
    error => report(error),
  );
  type ActiveRun = {
    cancelled: boolean;
    prepared: Promise<(() => Promise<unknown>) | null>;
    resolvePrepared(value: (() => Promise<unknown>) | null): void;
    sessionClose: Promise<(() => Promise<void>) | null>;
    resolveSessionClose(value: (() => Promise<void>) | null): void;
    done?: Promise<boolean>;
  };
  let active: ActiveRun | undefined;
  const background = new Set<Promise<boolean>>();
  const run = async (input: string, currentRun: ActiveRun): Promise<boolean> => {
    const errors: HHError[] = [];
    let prepared: Awaited<ReturnType<SendApi["send"]>> | undefined;
    let restored: Promise<unknown> | undefined;
    const restore = () => restored ??= conversation.completePendingAccess(prepared!.access_token);
    try {
      prepared = await send.send(input, event => workspace.receiveUser(event));
      currentRun.resolvePrepared(restore);
      if (!currentRun.cancelled) {
        const runId = crypto.randomUUID();
        let accessReady!: () => void;
        let accessFailed!: (cause: unknown) => void;
        const access = new Promise<void>((resolve, reject) => { accessReady = resolve; accessFailed = reject; });
        void access.catch(() => {});
        await runSessionTurn({ session, config: prepared.config,
          error: report,
          context(value) { workspace.updateContextWindow(value); },
          onEvent(event) {
            const scoped = { ...event, references: [...event.references,
              { type: "session_run_id", value: runId }, { type: "conversation_id", value: current.conversation_id }] };
            workspace.handleEvent(scoped);
          },
          finish: () => workspace.finish(),
          sessionClose(close) { currentRun.resolveSessionClose(close); },
          registered: () => access,
          event(event) {
            const data = event.data as any;
            const ready = event.source === "sessions" && event.type === "workspace_access_ready"
              && data?.workspace_path === prepared!.config.workspace_path
              && data?.filesystem_access === prepared!.config.filesystem_access && data?.apply === true
              && data?.registry_mode === prepared!.config.workspace_registry_mode;
            const failed = event.source === "session_runtime" && event.type === "command_failed"
              && String(event.command_id) === "1" && data?.command === "register_session";
            if (ready || failed) void restore().then(() => accessReady(), accessFailed);
          },
        });
      } else {
        currentRun.resolveSessionClose(null);
      }
    } catch (cause) {
      if (!prepared) currentRun.resolvePrepared(null);
      currentRun.resolveSessionClose(null);
      // Any failure that prevents this turn from reaching/continuing the
      // provider cancels the request, but never kills the host process.
      workspace.cancelRequest();
      errors.push(capture(cause, "chat"));
    }
    finally {
      // runSessionTurn has joined native shutdown here; a registration cancelled
      // before any terminal event can no longer apply permissions concurrently.
      if (prepared) try { await restore(); } catch (cause) { errors.push(capture(cause, "restore_access")); }
    }
    const error = combined(errors, "chat");
    if (error) {
      report(error);
      return false;
    }
    return true;
  };
  const cancelCurrent = async (): Promise<boolean> => {
    const currentRun = active;
    if (!currentRun) return true;
    currentRun.cancelled = true;
    const restore = await currentRun.prepared;
    let restored = true;
    if (restore) {
      try { await restore(); }
      catch (cause) { report(capture(cause, "restore_access")); restored = false; }
    }
    const close = await currentRun.sessionClose;
    let closed = true;
    if (close) {
      try { await close(); }
      catch (cause) { report(capture(cause, "session_close")); closed = false; }
    }
    if (currentRun.done) closed = (await currentRun.done) && closed;
    if (active === currentRun) active = undefined;
    return restored && closed;
  };

  return {
    workspace,
    isActive() { return active !== undefined; },
    async waitForIdle() { if (active?.done) await active.done; },
    setErrorHandler(handler: (error: unknown) => void) { report = handler; },
    async send(input: string): Promise<void> {
      if (active) await cancelCurrent();
      let resolvePrepared!: (value: (() => Promise<unknown>) | null) => void;
      const prepared = new Promise<(() => Promise<unknown>) | null>(resolve => { resolvePrepared = resolve; });
      let resolveSessionClose!: (value: (() => Promise<void>) | null) => void;
      const sessionClose = new Promise<(() => Promise<void>) | null>(resolve => { resolveSessionClose = resolve; });
      const currentRun: ActiveRun = { cancelled: false, prepared, resolvePrepared, sessionClose, resolveSessionClose };
      active = currentRun;
      const done = run(input, currentRun).finally(() => {
        if (active === currentRun) active = undefined;
        background.delete(done);
      });
      currentRun.done = done;
      background.add(done);
      await done;
    },
    cancel: cancelCurrent,
    async shutdown(): Promise<boolean> {
      const currentRun = active;
      if (currentRun) {
        await cancelCurrent();
      }
      const results = await Promise.all([...background]);
      return results.every(Boolean);
    },
  };
}
export type ChatApi = ReturnType<typeof createChatApi>;
