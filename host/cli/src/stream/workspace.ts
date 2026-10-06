import type { HHError } from "@hh/plugin-loader";
import { createResponseState, createToolState, extractProviderFields, extractResponseText } from "../../../../plugins/event-normalizer/src/index.js";
import type { RuntimeEvent, ToolActivity } from "../runtime.js";
import { capture, combined } from "../support.js";
import { toolActivityFromCall, toolActivityFromResultEvent } from "../tool-activity.js";

export type WorkspaceRow = {
  id: string;
  kind: "user" | "reasoning" | "assistant" | "summary" | "tool" | "status";
  text: string;
  durationMs?: number;
  tool?: ToolActivity;
};
type Page = { events: RuntimeEvent[]; has_older: boolean; has_newer: boolean };
export type PageSource = (before?: bigint, after?: bigint) => Promise<Page>;
type ToolCall = { id?: string; type?: string; function?: { name?: string; arguments?: string } };
export type ContextWindowState = {
  used: number | bigint;
  limit: number | bigint;
  checkpoint?: number | bigint;
  checkpointExact?: boolean;
};

const PAGE = 120;
const MAX_ROWS = PAGE * 2;
const json = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? String(item) : item);

export function rowKey(event: RuntimeEvent): string {
  const data = (event.data ?? {}) as any;
  const scope = event.references.filter(ref => ref.type !== "stream_id").map(ref => `${ref.type}:${ref.value}`).sort().join("|");
  const stream = event.references.find(ref => ref.type === "stream_id")?.value;
  if (event.type.startsWith("tool_")) {
    const callId = typeof data.call_id === "string" ? data.call_id
      : typeof data.tool_call?.id === "string" ? data.tool_call.id
        : undefined;
    if (callId) return `${scope}|tool:${callId}`;
    return `${scope}|tool:${data.turn_id}:${data.tool_index}`;
  }
  if (stream && event.type.endsWith("_snapshot")) return `${scope}|${stream}|${event.type}`;
  return `${scope}|${event.source}|${event.type}|${event.sequence}`;
}

function historyRow(event: RuntimeEvent): WorkspaceRow | null {
  const data = (event.data ?? {}) as any;
  if (data.error) return null;
  if (event.type === "user_message" && typeof data.content === "string") return { id: rowKey(event), kind: "user", text: data.content };
  const text = extractResponseText(event);
  if (text.error) throw text.error;
  if (event.type === "reasoning_snapshot" && text.value !== null) return { id: rowKey(event), kind: "reasoning", text: text.value };
  if (event.type === "content_snapshot" && text.value !== null) return { id: rowKey(event), kind: "assistant", text: text.value };
  if (event.type === "summary_snapshot" && text.value !== null) return { id: rowKey(event), kind: "summary", text: text.value };
  if (event.type === "tool_result") {
    const result = toolActivityFromResultEvent(event);
    const call = toolActivityFromCall(data.tool_call, "completed");
    const tool = call && result ? mergeTool(call, result) : result ?? call;
    if (tool) return { id: rowKey(event), kind: "tool", text: tool.name, tool };
  }
  return null;
}

function mergeTool(existing: ToolActivity, next: ToolActivity): ToolActivity {
  const rank = { pending: 0, running: 1, completed: 2, error: 2 } as const;
  return {
    ...existing,
    ...next,
    status: rank[next.status] >= rank[existing.status] ? next.status : existing.status,
    name: next.name === "tool" ? existing.name : next.name,
    input: Object.keys(next.input).length === 0 ? existing.input : next.input,
    metadata: next.metadata ?? existing.metadata,
    title: next.title ?? existing.title,
    output: next.output ?? existing.output,
    error: next.error ?? existing.error,
    rawError: next.rawError ?? existing.rawError,
    callPresent: Boolean(existing.callPresent || next.callPresent),
    resultPresent: next.resultPresent ?? existing.resultPresent,
  };
}

function eventError(event: RuntimeEvent): HHError | null {
  const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data) ? event.data as any : null;
  const error = data?.error;
  return error && typeof error.source === "string" && typeof error.operation === "string" && typeof error.type === "string"
    && typeof error.message === "string" && Array.isArray(error.data) && Array.isArray(error.causes) ? error as HHError : null;
}

export class ChatWorkspace {
  private pageEvents: RuntimeEvent[] = [];
  private recentRows = new Map<string, WorkspaceRow>();
  private liveRows = new Map<string, WorkspaceRow>();
  private sessionEvents: RuntimeEvent[] = [];
  private listeners = new Set<(id?: string, text?: string, append?: boolean) => void>();
  private responseState = createResponseState();
  private toolState = createToolState();
  private pendingWrite: Promise<void> = Promise.resolve();
  private errors: HHError[] = [];
  private reasoning = "";
  private content = "";
  private summary = "";
  private tools = new Map<number, ToolCall>();
  private toolIndexByCallId = new Map<string, number>();
  private lastReasoningEvent?: RuntimeEvent;
  private lastContentEvent?: RuntimeEvent;
  private lastSummaryEvent?: RuntimeEvent;
  private lastToolEvent = new Map<number, RuntimeEvent>();
  private savedReasoning = "";
  private savedContent = "";
  private savedSummary = "";
  private savedTools = new Map<number, string>();
  private thinkingStartedAt?: number;
  private replyingStartedAt?: number;
  private loading = false;
  private visibleLatest = true;
  private older = false;
  private newer = false;
  private contextWindowState: ContextWindowState | null = null;
  status: string | null = null;

  constructor(
    private loadPage: PageSource,
    private append: (event: RuntimeEvent) => Promise<void> = async () => {},
    private report: (error: HHError) => void = () => {},
    private notice: (error: HHError) => void = () => {},
  ) {}

  subscribe(listener: (id?: string, text?: string, append?: boolean) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(id?: string, text?: string, append = false) {
    for (const listener of this.listeners) listener(id, text, append);
  }
  private statusChanged() { this.changed("$status", this.statusText(), false); }
  private setStatus(value: string | null) {
    if (this.status === value) return;
    if (value === "Thinking") this.thinkingStartedAt ??= Date.now();
    if (value === "Replying") this.replyingStartedAt ??= Date.now();
    this.status = value;
    this.statusChanged();
  }
  statusText(now = Date.now()) {
    if (this.status === null) return "";
    if (this.status === "Thinking" && this.thinkingStartedAt !== undefined) {
      const seconds = Math.max(0, now - this.thinkingStartedAt) / 1000;
      return `Thinking (${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : Math.round(seconds)}s)`;
    }
    if (this.status === "Replying" && this.replyingStartedAt !== undefined) {
      const seconds = Math.max(0, now - this.replyingStartedAt) / 1000;
      return `Replying (${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : Math.round(seconds)}s)`;
    }
    return this.status;
  }
  get latestVisible() { return this.visibleLatest; }
  get renderBufferEvents(): readonly RuntimeEvent[] { return this.pageEvents; }
  get eventJournal(): readonly RuntimeEvent[] { return this.sessionEvents; }
  get hasOlder() { return this.older; }
  get hasNewer() { return this.newer; }
  get contextWindow() { return this.contextWindowState; }

  updateContextWindow(value: ContextWindowState) {
    this.contextWindowState = value;
    this.changed("$context");
  }

  view(): WorkspaceRow[] {
    const rows = new Map<string, WorkspaceRow>();
    for (const event of this.pageEvents) { const value = historyRow(event); if (value) rows.set(value.id, value); }
    if (this.visibleLatest) {
      for (const [key, value] of this.recentRows) rows.set(key, value);
      for (const [key, value] of this.liveRows) rows.set(key, value);
      if (this.status !== null) rows.set("$status", { id: "$status", kind: "status", text: this.statusText() });
    }
    return [...rows.values()].slice(-MAX_ROWS);
  }

  receiveUser(event: RuntimeEvent) {
    for (const [key, value] of this.liveRows) this.recentRows.set(key, value);
    while (this.recentRows.size > MAX_ROWS) this.recentRows.delete(this.recentRows.keys().next().value!);
    this.liveRows.clear();
    this.sessionEvents = [event];
    this.responseState = createResponseState();
    this.toolState = createToolState();
    this.reasoning = this.content = this.summary = "";
    this.tools.clear(); this.toolIndexByCallId.clear(); this.lastToolEvent.clear(); this.savedTools.clear();
    this.lastReasoningEvent = this.lastContentEvent = this.lastSummaryEvent = undefined;
    this.savedReasoning = this.savedContent = this.savedSummary = "";
    this.thinkingStartedAt = undefined;
    this.replyingStartedAt = undefined;
    if (this.visibleLatest) {
      const key = rowKey(event);
      const index = this.pageEvents.findIndex(item => rowKey(item) === key);
      if (index >= 0) this.pageEvents[index] = event;
      else this.pageEvents.push(event);
      if (this.pageEvents.length > MAX_ROWS) {
        this.pageEvents = this.pageEvents.slice(-MAX_ROWS);
        this.older = true;
      }
    }
    this.status = "Starting request";
    if (!this.visibleLatest) this.newer = true;
    this.changed();
    this.statusChanged();
  }

  cancelRequest() {
    this.thinkingStartedAt = undefined;
    this.replyingStartedAt = undefined;
    this.setStatus(null);
  }

  private fail(cause: unknown) {
    const error = capture(cause, "stream");
    this.errors.push(error);
    this.report(error);
  }

  private save(event: RuntimeEvent) {
    this.pendingWrite = this.pendingWrite.then(async () => {
      try {
        await this.append(event);
        const data = (event.data ?? {}) as any;
        if (event.type === "reasoning_snapshot") this.savedReasoning = data.reasoning ?? this.savedReasoning;
        if (event.type === "content_snapshot") this.savedContent = data.content ?? this.savedContent;
        if (event.type === "summary_snapshot") this.savedSummary = data.content ?? this.savedSummary;
        if (event.type === "tool_snapshot") this.savedTools.set(Number(data.tool_index), json(data.tool_call));
      } catch (cause) { this.fail(cause); }
    });
  }

  private updateLatestBuffer(event: RuntimeEvent) {
    if (!this.visibleLatest) return;
    const key = rowKey(event);
    const index = this.pageEvents.findIndex(item => rowKey(item) === key);
    if (index >= 0) this.pageEvents[index] = event;
    else this.pageEvents.push(event);
    if (this.pageEvents.length > MAX_ROWS) {
      this.pageEvents = this.pageEvents.slice(-MAX_ROWS);
      this.older = true;
    }
    this.changed();
  }

  handleEvent(event: RuntimeEvent) {
    this.sessionEvents.push(event);

    const error = eventError(event);
    if (error) this.notice(error);
    const data = (event.data ?? {}) as any;

    if (event.source === "sessions" && event.type === "context_usage"
      && (typeof data.used === "number" || typeof data.used === "bigint")
      && (typeof data.limit === "number" || typeof data.limit === "bigint")) {
      this.updateContextWindow({
        used: data.used,
        limit: data.limit,
        ...((typeof data.checkpoint === "number" || typeof data.checkpoint === "bigint") ? { checkpoint: data.checkpoint } : {}),
        ...(typeof data.checkpoint_exact === "boolean" ? { checkpointExact: data.checkpoint_exact } : {}),
      });
      this.save(event);
      return;
    }

    if (event.type === "request_start") {
      const response = this.responseState.updateResponseState(event); if (response.error) this.fail(response.error);
      const tool = this.toolState.updateToolState(event); if (tool.error) this.fail(tool.error);
      this.setStatus("Starting request");
      this.save(event);
      return;
    }

    if (event.source === "provider" && event.type === "data") {
      const response = this.responseState.updateResponseState(event);
      const tool = this.toolState.updateToolState(event);
      const fields = extractProviderFields(event);
      for (const result of [response, tool, fields]) if (result.error) this.fail(result.error);
      if (fields.value) for (const delta of fields.value) {
        if (delta.reasoning) {
          this.reasoning += delta.reasoning;
          this.lastReasoningEvent = event;
        }
        if (delta.content) {
          if (data.phase === "summary") {
            this.summary += delta.content;
            this.lastSummaryEvent = event;
          } else {
            this.content += delta.content;
            this.lastContentEvent = event;
          }
        }
      }
      if (response.value === "dang_suy_nghi") this.setStatus("Thinking");
      if (response.value === "dang_tra_loi") this.setStatus("Replying");
      if (tool.value === "dang_gui_yeu_cau") this.setStatus("Sending tool request to runtime");
      return;
    }

    if (event.type === "reasoning_snapshot" && typeof data.reasoning === "string") {
      this.reasoning = data.reasoning; this.lastReasoningEvent = event;
      const durationMs = this.thinkingStartedAt === undefined ? undefined : Math.max(0, Date.now() - this.thinkingStartedAt);
      this.thinkingStartedAt = undefined;
      this.liveRows.set("live:reasoning", { id: "live:reasoning", kind: "reasoning", text: this.reasoning, durationMs });
      this.liveRows.delete("live:reasoning");
      this.updateLatestBuffer(event);
      this.setStatus("Replying");
      this.save(event);
      return;
    }
    if (event.type === "content_snapshot" && typeof data.content === "string") {
      this.content = data.content; this.lastContentEvent = event;
      this.liveRows.delete("live:assistant");
      this.replyingStartedAt = undefined;
      this.updateLatestBuffer(event);
      this.save(event);
      return;
    }
    if (event.type === "summary_snapshot" && typeof data.content === "string") {
      this.summary = data.content; this.lastSummaryEvent = event;
      this.liveRows.delete("live:summary");
      this.updateLatestBuffer(event);
      this.save(event);
      return;
    }

    if (event.source === "sessions" && (event.type === "tool_snapshot" || event.type === "tool_ready" || event.type === "tool_call" || event.type === "tool_result")) {
      const tool = this.toolState.updateToolState(event); if (tool.error) this.fail(tool.error);
      const directIndex = Number(data.tool_index);
      const callId = typeof data.call_id === "string" ? data.call_id
        : typeof data.tool_call?.id === "string" ? data.tool_call.id : undefined;
      const index = Number.isSafeInteger(directIndex) ? directIndex
        : callId !== undefined ? this.toolIndexByCallId.get(callId) : undefined;
      const key = `live:tool:${index ?? String(callId ?? "event")}`;
      if (event.type === "tool_snapshot" && index !== undefined) {
        this.tools.set(index, structuredClone(data.tool_call)); this.lastToolEvent.set(index, event);
        if (typeof data.tool_call?.id === "string") this.toolIndexByCallId.set(data.tool_call.id, index);
      }
      if (event.type === "tool_call" && index !== undefined && data.tool_call) {
        this.tools.set(index, structuredClone(data.tool_call));
        this.lastToolEvent.set(index, event);
      }

      if (tool.value === "da_gui_yeu_cau") this.setStatus("Tool request sent to runtime");
      if (tool.value === "da_tiep_nhan") this.setStatus("Runtime accepted tool request");

      if (event.type === "tool_result") {
        const call = index !== undefined ? this.tools.get(index) : undefined;
        const completeEvent: RuntimeEvent = {
          ...event,
          data: { ...data, ...(call ? { tool_call: structuredClone(call) } : {}) },
        };
        this.updateLatestBuffer(completeEvent);
        this.setStatus("Tool completed and returned result");
        this.save(completeEvent);
        return;
      }
      this.save(event);
      return;
    }

    if (event.type === "request_finished") {
      this.save(event);
      return;
    }
    if (event.type === "request_failed") {
      this.save(event);
      return;
    }

    this.save(event);
  }

  private finalSnapshot(type: "reasoning" | "content" | "summary", text: string, base?: RuntimeEvent): RuntimeEvent | null {
    if (!base || !text) return null;
    return { ...base, source: "provider", type: `${type}_snapshot`, data: {
      phase: type === "summary" ? "summary" : "request",
      ...(type === "reasoning" ? { reasoning: text } : { content: text }),
    } };
  }

  async finish() {
    await this.pendingWrite;
    const final: RuntimeEvent[] = [];
    if (this.reasoning !== this.savedReasoning) { const e = this.finalSnapshot("reasoning", this.reasoning, this.lastReasoningEvent); if (e) final.push(e); }
    if (this.content !== this.savedContent) { const e = this.finalSnapshot("content", this.content, this.lastContentEvent); if (e) final.push(e); }
    if (this.summary !== this.savedSummary) { const e = this.finalSnapshot("summary", this.summary, this.lastSummaryEvent); if (e) final.push(e); }
    for (const [index, call] of this.tools) {
      if (json(call) === this.savedTools.get(index)) continue;
      const base = this.lastToolEvent.get(index); if (!base) continue;
      final.push({ ...base, source: "sessions", type: "tool_snapshot", data: { turn_id: (base.data as any)?.turn_id, tool_index: index, tool_call: structuredClone(call), ready: false } });
    }
    for (const event of final) this.save(event);
    await this.pendingWrite;
    // Status belongs to the lifetime of the whole Session turn, not to an
    // individual provider request inside the tool loop. Only remove it when
    // runSessionTurn has actually finished/cancelled the Session.
    this.thinkingStartedAt = undefined;
    this.replyingStartedAt = undefined;
    this.setStatus(null);
    const error = combined(this.errors.splice(0), "finalize_stream");
    if (error) throw error;
  }

  async latest() {
    if (this.loading) return;
    this.loading = true;
    try {
      const page = await this.loadPage();
      this.pageEvents = page.events;
      const keys = new Set(page.events.map(rowKey));
      for (const key of this.recentRows.keys()) if (keys.has(key)) this.recentRows.delete(key);
      this.visibleLatest = true; this.older = page.has_older; this.newer = false;
      this.changed();
    } finally { this.loading = false; }
  }

  async page(direction: "older" | "newer") {
    if (this.loading || this.pageEvents.length === 0) return;
    if (direction === "older" && !this.older || direction === "newer" && !this.newer) return;
    this.loading = true;
    const wasLatest = this.visibleLatest;
    if (direction === "older" && this.pageEvents.length > PAGE) this.visibleLatest = false;
    try {
      const first = BigInt(this.pageEvents[0]!.row_position!);
      const last = BigInt(this.pageEvents[this.pageEvents.length - 1]!.row_position!);
      const page = direction === "older" ? await this.loadPage(first) : await this.loadPage(undefined, last);
      if (direction === "older") {
        const joined = [...page.events, ...this.pageEvents];
        const removed = Math.max(0, joined.length - MAX_ROWS);
        this.pageEvents = joined.slice(0, MAX_ROWS);
        this.older = page.has_older; this.newer ||= removed > 0; this.visibleLatest = wasLatest && removed === 0;
      }
      if (direction === "newer") {
        this.pageEvents = [...this.pageEvents, ...page.events].slice(-MAX_ROWS);
        const keys = new Set(page.events.map(rowKey));
        for (const key of this.recentRows.keys()) if (keys.has(key)) this.recentRows.delete(key);
        this.older = true; this.newer = page.has_newer; this.visibleLatest = !page.has_newer;
      }
      this.changed();
    } catch (cause) { this.visibleLatest = wasLatest; throw cause; }
    finally { this.loading = false; }
  }
}
