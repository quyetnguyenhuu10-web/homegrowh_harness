import { expect, test } from "bun:test";
import { createChatApi } from "../src/chat-api.js";
import type { ConversationApi } from "../src/lib/conversation-api.js";
import type { DatabaseApi } from "../src/lib/database-api.js";
import type { SendApi, SendResult } from "../src/send-api.js";
import type { SessionApi, SessionConnectionApi } from "../src/domain/session.js";
import type { RuntimeEvent } from "../src/runtime.js";
import type { ModelApi } from "../src/lib/model-api.js";
import { EventBus } from "../src/event-bus.js";
import { hostError } from "../src/support.js";
import { deferred, idle } from "./helpers.js";

function fixture(mode: "success" | "failure" | "cancel" | "crash") {
  const received: RuntimeEvent[] = []; const order: string[] = [];
  const notices: unknown[] = [];
  const started = deferred<void>(); const tokenRendered = deferred<void>();
  const queue: RuntimeEvent[] = [];
  let waiter: ReturnType<typeof deferred<RuntimeEvent | null>> | undefined;
  let closed = false; let commandId = 0;
  const original = hostError("sandbox", "registry", "system_error", "Access denied", [{ code: 5 }]);
  const callbackAborted = hostError("sessions", "request", "dependency_error", "Provider request could not be completed", [], [
    hostError("provider", "compaction", "dependency_error", "Response request failed", [{ model: "fixture", phase: "response_request" }], [
      hostError("provider", "request", "system_error", "Callback aborted", [
        { api: "curl_easy_perform", category: "libcurl", code: 42, url: "https://example.invalid" },
        { category: "cpr", code: 25, message: "Callback aborted" },
      ]),
    ]),
  ]);
  const event = (type: string, data: unknown, source = "sessions", command_id?: number): RuntimeEvent => ({
    kind: "event", source, type, data, references: [{ type: "stream_id", value: "s" }],
    sequence: received.length + queue.length + 1, timestamp_ms: 1, level: 2, command_id,
  });
  const push = (event: RuntimeEvent) => { if (waiter) { waiter.resolve(event); waiter = undefined; } else queue.push(event); };
  const config = { workspace_path: "fixture", filesystem_access: "read_only", workspace_registry_mode: "reconcile",
    settings_path: "fixture", credential_signature: "fixture", model_id: "fixture" };
  const conversation = { currentConversation: () => ({ conversation_id: "c", db_path: "db", db_file: "file", repository: null }),
    completePendingAccess: async (token: string) => { expect(token).toBe("owner"); order.push("restore"); return {} },
  } as unknown as ConversationApi;
  const user = event("user_message", { content: "hi" }, "host_cli");
  const bus = new EventBus();
  const send = { send: async (_input: string) => {
    await bus.emit(user);
    return { config, access_token: "owner" } as SendResult;
  }, setErrorHandler: () => {} } satisfies SendApi;
  const database = { appendEvent: async (_directory: string, _file: string, event: RuntimeEvent) => {
    received.push(event); order.push(event.type);
  }, appendUser: async (_directory: string, _file: string, event: RuntimeEvent) => {
    event.row_position = 1n; received.push(event); order.push(event.type); return { row_position: 1n };
  }, page: async () => ({ events: [], has_older: false, has_newer: false }) } as unknown as DatabaseApi;
  const connection: SessionConnectionApi = { id: 1n,
    async readEvent() {
      if (queue.length) return queue.shift()!;
      if (closed) return null;
      waiter = deferred<RuntimeEvent | null>(); return waiter.promise;
    },
    parseEvent: async raw => raw as RuntimeEvent,
    async command(name) {
      const id = ++commandId; order.push(name);
      if (name === "register_session") {
        push(event("workspace_access_ready", { workspace_path: "wrong", filesystem_access: "read_only", registry_mode: "reconcile", apply: true }));
        await idle(); expect(order.includes("restore")).toBe(false);
        if (mode === "failure") {
          push(event("command_failed", { command: "register_session", error: original }, "session_runtime", id));
          throw original;
        }
        push(event("workspace_access_ready", { workspace_path: "fixture", filesystem_access: "read_only", registry_mode: "reconcile", apply: true }));
      }
      if (name === "declare_request") expect(order.includes("restore")).toBe(true);
      if (name === "start_request") {
        push(event("request_start", { turn_id: 1 }));
        push(event("data", { phase: "request", raw: '{"choices":[{"delta":{"content":"tail"}}]}' }, "provider"));
        started.resolve();
      }
      return { command_id: id, state: name === "complete_request" ? "finished" : "request",
        result: name === "request_status" ? { turn_id: 1n, model_finished: mode === "success", tools_seen: 0n, tools_completed: 0n, next_tool: null } : {} };
    },
    async closeSession() {
      order.push("native_close");
      if (mode === "cancel") push(event("request_failed", { error: callbackAborted }));
    },
    async close() { order.push("transport_close"); closed = true; waiter?.resolve(null); waiter = undefined; },
  };
  const model = { setActiveModel: async () => {}, setErrorHandler: () => {}, listModels: async () => [], activeModel: async () => ({}) } as unknown as ModelApi;
  const chat = createChatApi(conversation, database, send, { open: async () => connection } as SessionApi, model, bus);
  chat.setErrorHandler(error => notices.push(error));
  chat.workspace.subscribe(() => {
    if (chat.workspace.eventJournal.some(event => event.source === "provider" && event.type === "data")) tokenRendered.resolve();
  });
  const crash = () => { waiter?.reject(original); waiter = undefined; closed = true; };
  return { chat, received, order, original, callbackAborted, notices, started, tokenRendered, crash };
}

test.each(["success", "failure"] as const)("access restores once for the matching registration %s", async mode => {
  const f = fixture(mode);
  await f.chat.send("hi");
  expect(f.chat.workspace.view().some(row => row.kind === "user" && row.text === "hi")).toBe(true);
  if (mode === "failure") expect(f.notices).toContain(f.original);
  expect(f.order.filter(item => item === "restore")).toHaveLength(1);
  expect(f.order.filter(item => item === "transport_close")).toHaveLength(1);
});
test("cancel finalizes output before transport shutdown and joins cleanup", async () => {
  const f = fixture("cancel"); const running = f.chat.send("hi");
  await f.tokenRendered.promise;
  await f.chat.cancel();
  expect(f.order).toContain("native_close");
  expect(f.order).toContain("transport_close");
  await running;
  expect(f.received.find(event => event.type === "content_snapshot")?.data).toMatchObject({ content: "tail" });
  expect(f.order.indexOf("content_snapshot")).toBeLessThan(f.order.indexOf("transport_close"));
  expect(f.order.indexOf("content_snapshot")).toBeLessThan(f.order.indexOf("native_close"));
  expect(f.notices).not.toContain(f.callbackAborted);
  expect(f.chat.workspace.eventJournal.some(event => event.type === "request_failed")).toBe(false);
});
test("runtime crash salvages received tokens and preserves the primary native error", async () => {
  const f = fixture("crash"); const running = f.chat.send("hi");
  await f.tokenRendered.promise; f.crash();
  await running;
  expect(f.notices).toContain(f.original);
  expect(f.received.find(event => event.type === "content_snapshot")?.data).toMatchObject({ content: "tail" });
});

test("send preparation failure cancels the request before opening Session/provider", async () => {
  const failure = hostError("cli_send", "send", "configuration_error", "Missing provider config")
  const conversation = {
    currentConversation: () => ({ conversation_id: "c", db_path: "db", db_file: "file", repository: null }),
    completePendingAccess: async () => ({}),
  } as unknown as ConversationApi
  const database = { page: async () => ({ events: [], has_older: false, has_newer: false }), appendEvent: async () => {},
    appendUser: async (_directory: string, _file: string, event: RuntimeEvent) => { event.row_position = 1n; return { row_position: 1n } } } as unknown as DatabaseApi
  const bus = new EventBus()
  const send = {
    async send(_input: string) {
      await bus.emit({ kind: "event", source: "host_cli", type: "user_message", data: { content: "hi" },
        references: [{ type: "conversation_id", value: "c" }], sequence: 1, timestamp_ms: 1, level: 2 })
      throw failure
    },
    setErrorHandler: () => {},
  } as SendApi
  let opened = 0
  const model = { setActiveModel: async () => {}, setErrorHandler: () => {}, listModels: async () => [], activeModel: async () => ({}) } as unknown as ModelApi
  const chat = createChatApi(conversation, database, send,
    { open: async () => { ++opened; throw new Error("must not open") } } as SessionApi, model, bus)
  chat.setErrorHandler(() => {})
  await chat.send("hi")
  expect(opened).toBe(0)
  expect(chat.workspace.status).toBeNull()
  expect(chat.workspace.view().some(row => row.kind === "status")).toBe(false)
})
