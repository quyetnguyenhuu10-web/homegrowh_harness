import { expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockFile } from "../../../lib/file_lock/src/index.js";
import { ChatWorkspace } from "../src/stream/workspace.js";
import type { RuntimeEvent } from "../src/runtime.js";
import { deferred } from "./helpers.js";
import { hostError } from "../src/support.js";

let sequence = 0;
function event(type: string, data: unknown = {}, source = "provider", stream = "one"): RuntimeEvent {
  return { kind: "event", sequence: ++sequence, timestamp_ms: 1, source, type, level: 2,
    references: [{ type: "stream_id", value: stream }], data };
}
const delta = (value: unknown, phase = "request", stream = "one") => event("data", {
  phase, raw: JSON.stringify({ choices: [{ delta: value }] }),
}, "provider", stream);

test("native handle excludes another process and releases only after flushed restore", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-lock-"));
  const path = join(directory, "repo.json");
  await writeFile(path, '{"access":"full_access"}');
  let file: Awaited<ReturnType<typeof lockFile>> | undefined;
  try {
    file = await lockFile(path);
    const original = await file.read();
    await file.write('{"access":"pending"}');
    await expect(lockFile(path)).rejects.toMatchObject({ source: "file_lock", type: "system_error" });
    await file.write(original); await file.close(); file = undefined;
    expect(await readFile(path, "utf8")).toBe(original);
  } finally { await file?.close(); await rm(directory, { recursive: true, force: true }); }
}, 15000);

test("reasoning delta only drives Thinking status; snapshot reveals reasoning once and starts Replying", async () => {
  const gate = deferred<void>();
  const persisted: RuntimeEvent[] = [];
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }), async item => {
    await gate.promise; persisted.push(item);
  });
  workspace.handleEvent(delta({ reasoning_content: "a" }));
  expect(workspace.status).toBe("Thinking");
  expect(workspace.view().some(row => row.kind === "reasoning")).toBe(false);
  expect(workspace.view().at(-1)?.kind).toBe("status");
  expect(workspace.view().at(-1)?.text).toStartWith("Thinking (");
  expect(persisted).toEqual([]);
  workspace.handleEvent(event("reasoning_snapshot", { phase: "request", reasoning: "a" }));
  expect(workspace.view().find(row => row.kind === "reasoning")?.text).toBe("a");
  expect(workspace.view().at(-1)).toMatchObject({ kind: "status" });
  expect(workspace.view().at(-1)?.text).toStartWith("Replying (");
  gate.resolve(); await workspace.finish();
  expect(persisted.map(item => item.type)).toEqual(["reasoning_snapshot"]);
});

test("request_finished does not clear the Session status; finish clears it", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  expect(workspace.status).toBeNull();
  expect(workspace.view().some(row => row.kind === "status")).toBe(false);
  workspace.handleEvent(event("request_start", { turn_id: 1 }, "sessions"));
  expect(workspace.view().at(-1)?.kind).toBe("status");
  workspace.handleEvent(event("request_finished", { turn_id: 1 }, "sessions"));
  expect(workspace.view().at(-1)?.kind).toBe("status");
  expect(workspace.status).not.toBeNull();
  await workspace.finish();
  expect(workspace.status).toBeNull();
  expect(workspace.view().some(row => row.kind === "status")).toBe(false);
});

test("provider request finish can transition directly into tool status without a gap", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  workspace.handleEvent(event("request_start", { turn_id: 1 }, "sessions"));
  workspace.handleEvent(delta({ content: "reply" }));
  expect(workspace.status).toBe("Replying");

  workspace.handleEvent(event("request_finished", { turn_id: 1 }, "sessions"));
  expect(workspace.status).toBe("Replying");
  expect(workspace.view().at(-1)?.kind).toBe("status");

  workspace.handleEvent(event("tool_snapshot", {
    turn_id: 1,
    tool_index: 0,
    tool_call: { id: "call", type: "function", function: { name: "read_file", arguments: "{}" } },
    ready: false,
  }, "sessions"));
  expect(workspace.status).toBe("Tool request sent to runtime");
  expect(workspace.view().at(-1)?.text).toBe("Tool request sent to runtime");

  await workspace.finish();
  expect(workspace.status).toBeNull();
});

test("context window follows native session checkpoint events", () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  workspace.updateContextWindow({ used: 1200n, limit: 64000n, checkpointExact: false });
  expect(workspace.contextWindow).toEqual({ used: 1200n, limit: 64000n, checkpointExact: false });

  workspace.handleEvent(event("context_usage", {
    turn_id: 1,
    used: 1536n,
    limit: 64000n,
    checkpoint: 1400n,
    checkpoint_exact: true,
    tools_completed: 1,
  }, "sessions"));
  expect(workspace.contextWindow).toEqual({
    used: 1536n,
    limit: 64000n,
    checkpoint: 1400n,
    checkpointExact: true,
  });
});

test("content delta is buffered but hidden until content_snapshot", () => {
  let reads = 0;
  const workspace = new ChatWorkspace(async () => { ++reads; return { events: [], has_older: false, has_newer: false }; });
  const first = delta({ content: "a" });
  const second = delta({ content: "b" });
  workspace.handleEvent(first);
  workspace.handleEvent(second);
  expect(reads).toBe(0);
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "assistant")).toBe(false);
  workspace.handleEvent(event("content_snapshot", { phase: "request", content: "ab" }));
  expect(workspace.view().find(row => row.kind === "assistant")?.text).toBe("ab");
});

test("tool phases only update status; tool_result creates the single complete tool row", async () => {
  const persisted: RuntimeEvent[] = [];
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }), async item => { persisted.push(item); });
  workspace.handleEvent(delta({ tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "read_file", arguments: "{}" } }] }));
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "tool")).toBe(false);
  expect(workspace.view().at(-1)?.text).toBe("Sending tool request to runtime");

  workspace.handleEvent(event("tool_snapshot", { turn_id: 1, tool_index: 0, tool_call: { id: "call", type: "function", function: { name: "read_file", arguments: "{}" } }, ready: false }, "sessions"));
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "tool")).toBe(false);
  expect(workspace.view().at(-1)?.text).toBe("Tool request sent to runtime");

  workspace.handleEvent(event("tool_ready", { turn_id: 1, tool_index: 0, tool_call: { id: "call", type: "function", function: { name: "read_file", arguments: "{}" } } }, "sessions"));
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "tool")).toBe(false);
  expect(workspace.view().at(-1)?.text).toBe("Runtime accepted tool request");

  workspace.handleEvent(event("tool_call", { call_id: "call", tool_call: { id: "call", type: "function", function: { name: "read_file", arguments: { path: "x" } } } }, "sessions"));
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "tool")).toBe(false);
  expect(workspace.view().at(-1)?.text).toBe("Runtime accepted tool request");

  workspace.handleEvent(event("tool_result", { call_id: "call", result: { content: "ok" } }, "sessions"));
  let rows = workspace.view();
  expect(workspace.renderBufferEvents).toHaveLength(1);
  expect(rows.find(row => row.kind === "tool")?.tool).toMatchObject({
    name: "read_file", status: "completed", callId: "call",
  });
  expect(rows.at(-1)).toMatchObject({ kind: "status", text: "Tool completed and returned result" });
  await workspace.finish();
  rows = workspace.view();
  expect(rows.at(-1)?.kind).toBe("tool");
  expect(persisted.find(item => item.type === "tool_result")?.data).toMatchObject({
    tool_call: { function: { name: "read_file" } }, result: { content: "ok" },
  });
});

test("edit tool result preserves call input and git UI metadata required for diff rendering", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const call = {
    id: "edit-1",
    type: "function",
    function: {
      name: "edit_file",
      arguments: JSON.stringify({ path: "a.txt", old_content: "old\n", new_content: "new\n" }),
    },
  };
  workspace.handleEvent(event("tool_snapshot", { turn_id: 1, tool_index: 0, tool_call: call, ready: false }, "sessions"));
  workspace.handleEvent(event("tool_call", { call_id: "edit-1", tool_call: call }, "sessions"));
  workspace.handleEvent(event("tool_result", {
    call_id: "edit-1",
    result: { content: JSON.stringify({ tool: "edit_file", results: [{ ok: true, value: {} }] }) },
  }, "sessions"));
  await workspace.finish();
  const tool = workspace.view().find(row => row.kind === "tool")?.tool;
  expect(tool).toMatchObject({
    name: "edit_file",
    status: "completed",
    input: { path: "a.txt", old_content: "old\n", new_content: "new\n" },
    metadata: { edit_succeeded: true, edit_applied: 1 },
  });
});

test("event journal keeps the original event order", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const first = delta({ reasoning: "a" });
  const second = event("reasoning_snapshot", { phase: "request", reasoning: "a" });
  const third = event("tool_result", { result: { content: "ok" } }, "sessions");
  workspace.handleEvent(first); workspace.handleEvent(second); workspace.handleEvent(third);
  expect(workspace.eventJournal).toEqual([first, second, third]);
  await workspace.finish();
  expect(workspace.eventJournal).toEqual([first, second, third]);
});

test("error event goes to notification, not transcript, and still persists", async () => {
  const notices: unknown[] = [];
  const persisted: RuntimeEvent[] = [];
  const original = hostError("sandbox", "SetFileSecurityW", "system_error", "Access is denied", [{ path: "x" }]);
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }),
    async item => { persisted.push(item); }, () => {}, error => notices.push(error));
  const item = event("path_error", { path: "x", error: original }, "sandbox");
  item.level = 4;
  workspace.handleEvent(item);
  await workspace.finish();
  expect(notices).toEqual([original]);
  expect(workspace.view().some(row => row.text.includes("Access is denied"))).toBe(false);
  expect(persisted).toEqual([item]);
});

test("user event appears immediately in the same live request buffer", () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const user = event("user_message", { content: "hello" }, "host_cli");
  workspace.receiveUser(user);
  expect(workspace.renderBufferEvents).toEqual([user]);
  expect(workspace.view().find(row => row.kind === "user")?.text).toBe("hello");
});

test("finish folds only the unsaved live tail into final snapshots", async () => {
  const persisted: RuntimeEvent[] = [];
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }),
    async item => { persisted.push(item); });
  workspace.handleEvent(event("request_start", { turn_id: 1 }, "sessions"));
  workspace.handleEvent(delta({ reasoning: "abc" }));
  workspace.handleEvent(event("reasoning_snapshot", { phase: "request", reasoning: "abc" }));
  await workspace.finish();
  workspace.handleEvent(delta({ reasoning: "de", content: "reply" }));
  workspace.handleEvent(delta({ content: "summary" }, "summary"));
  await workspace.finish();
  expect(persisted.filter(item => item.type === "reasoning_snapshot").at(-1)!.data).toMatchObject({ reasoning: "abcde" });
  expect(persisted.find(item => item.type === "content_snapshot")!.data).toMatchObject({ content: "reply" });
  expect(persisted.find(item => item.type === "summary_snapshot")!.data).toMatchObject({ content: "summary" });
  expect(persisted.some(item => item.type === "data")).toBe(false);
});

test("failed salvage keeps current live state and reports the original DB error", async () => {
  const failure = hostError("database", "append", "system_error", "Disk full", [{ code: 112 }]);
  const notices: unknown[] = [];
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }),
    async () => { throw failure; }, error => notices.push(error));
  workspace.handleEvent(delta({ content: "tail" }));
  await expect(workspace.finish()).rejects.toBe(failure);
  expect(notices).toContain(failure);
});

test("scroll only hides the live request; returning to latest shows the same buffer", async () => {
  const events = Array.from({ length: 400 }, (_, index) => ({ ...event("user_message", { content: `row ${index}` }, "host"), row_position: BigInt(index + 1) }));
  const workspace = new ChatWorkspace(async (before, after) => {
    const filtered = events.filter(e => before ? BigInt(e.row_position) < before : after ? BigInt(e.row_position) > after : true);
    return { events: after ? filtered.slice(0, 120) : filtered.slice(-120),
      has_older: after ? true : filtered.length > 120, has_newer: after ? filtered.length > 120 : before !== undefined };
  });
  await workspace.latest(); await workspace.page("older"); await workspace.page("older");
  expect(workspace.latestVisible).toBe(false);
  workspace.handleEvent(delta({ content: "live request tail" }));
  expect(workspace.view().some(row => row.text.includes("live request tail"))).toBe(false);
  const before = [...workspace.renderBufferEvents];
  await workspace.latest();
  expect(workspace.renderBufferEvents).not.toEqual(before);
  expect(workspace.view().some(row => row.kind === "assistant")).toBe(false);
  expect(workspace.view().at(-1)?.text).toStartWith("Replying (");
});

test("DB page loading cannot overwrite the current request buffer", async () => {
  const gate = deferred<void>();
  const workspace = new ChatWorkspace(async () => { await gate.promise; return { events: [], has_older: false, has_newer: false }; });
  const loading = workspace.latest();
  await Promise.resolve();
  const live = delta({ content: "live while DB loads" });
  workspace.handleEvent(live);
  gate.resolve(); await loading;
  expect(workspace.renderBufferEvents).toEqual([]);
  expect(workspace.view().some(row => row.kind === "assistant")).toBe(false);
  expect(workspace.view().at(-1)?.text).toStartWith("Replying (");
});
