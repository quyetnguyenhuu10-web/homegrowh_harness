import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(import.meta.url);
const { build } = require(process.env.HH_TEST_ESBUILD || "esbuild");
const bundle = await build({
  stdin: { contents: 'export {createSessionToolExecutorOwner} from "./package/chat-workspace/src/backend/session_tool_executor.public.ts"; export {createToolStatusParser} from "./lib/tool-status/src/tool_status.public.ts";', resolveDir: repo },
  alias: { "@hh/error-contract": resolve(repo, "package/error_contract/src/error.public.ts") },
  bundle: true, write: false, format: "esm", platform: "node", target: "node24",
});
const { createSessionToolExecutorOwner, createToolStatusParser } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const parser = createToolStatusParser(JSON.parse(await readFile(resolve(repo, "lib/tool-status/tool_status.json"), "utf8")));

const ownerId = "source", sendId = "original-send";
const rejected = { source: "chat_workspace", operation: "SendMessage", type: "state_error",
  message: "Target conversation must belong to the same repository", data: [{ target: "other" }],
  causes: [{ source: "test", operation: "repository", type: "state_error", message: "different", data: [], causes: [] }] };
const receipt = ({ id, conversationId }) => ({ accepted: true, inputId: id, conversationId, delivery: "send" });
const hash = (callId, target) => "tool-send-" + createHash("sha256").update(JSON.stringify([
  ownerId, sendId, "7", "2", callId, "", target,
])).digest("hex");

function fixture() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const packets = [];
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    const packet = JSON.parse(chunk.toString("utf8"));
    packets.push(packet);
    assert.equal(packet.operation, "init", "conversation tools must not execute inside the sandbox child");
    child.stdout.write(JSON.stringify({ version: 1, operation: "ready", error: null }) + "\n");
    done();
  } });
  child.stdin.once("finish", () => { child.stdout.end(); child.emit("close", 0, null); });
  child.kill = () => { child.stdin.end(); return true; };
  const calls = [];
  let released = 0;
  let serial = 0;
  const catalog = { currentConversationId: ownerId, conversations: [
    { id: ownerId, title: "Source", status: "active" }, { id: "target", title: "Target", status: "idle" },
  ] };
  const owner = createSessionToolExecutorOwner({
    executable: "fixture-native.exe", launchExecutor: () => child,
    async resolvePolicy(conversationId, actualSendId) {
      assert.equal(conversationId, ownerId); assert.equal(actualSendId, sendId);
      return { policy: {}, async release() { released++; } };
    },
    report(cause) { throw cause; },
    async listConversations(scope) { calls.push({ scope }); return catalog; },
    async sendMessage(scope, message) {
      calls.push({ scope, message });
      if (message.conversationId === "other") throw rejected;
      return receipt(message);
    },
  });
  function request(name, args, callId, lane = "ordinary") {
    const call = { id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } };
    const route = { turnId: "7", toolIndex: "2", toolCallId: callId };
    const packet = { version: 1, id: "tool.reply.7." + (++serial),
      operation: "execute", lane, call, turn_id: "7", tool_index: "2" };
    return { call, packet, route, run: () => owner.toolDispatch(ownerId, sendId, route, packet) };
  }
  return { owner, calls, packets, catalog, request,
    async start() { await owner.prepare(ownerId, sendId, repo); },
    async close() { await owner.release(ownerId, sendId); await owner.close(); assert.equal(released, 1); } };
}

function content(response, call) {
  assert.equal(response.operation, "executed");
  assert.equal(response.error, null);
  assert.deepEqual(response.events, []);
  assert.deepEqual(response.value.tool_call, call);
  assert.equal(response.value.result_message.role, "tool");
  assert.equal(response.value.result_message.tool_call_id, call.id);
  return response.value.result_message.content;
}

test("canonical direct and Execute-child conversation calls preserve exact raw results and replay identity", async () => {
  const f = fixture(); await f.start();
  try {
    const list = f.request("ListConversations", {}, "list");
    assert.deepEqual(JSON.parse(content(await list.run(), list.call)), f.catalog);
    assert.deepEqual(await list.run(), await list.run());
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].scope.conversationId, ownerId);
    assert.equal(f.calls[0].scope.sendId, sendId);
    const child = f.request("SendMessage", { conversationId: "target", text: "Task" }, "parent/child/0", "batch");
    const raw = content(await child.run(), child.call);
    assert.deepEqual(JSON.parse(raw), { accepted: true, conversationId: "target", inputId: hash(child.call.id, "target"), delivery: "send" });
    assert.equal(f.calls[1].scope.toolCallId, child.call.id);
    assert.equal(f.calls[1].scope.turnId, "7");
    assert.equal(f.calls[1].scope.toolIndex, "2");
    assert.equal(parser.project("SendMessage", { conversationId: "target", text: "Task" }, parser.normalize(raw)).payload.success, true);
    assert.equal(f.calls[1].message.text, "Task");
    await child.run(); assert.equal(f.calls.length, 2);
    await assert.rejects(f.owner.toolDispatch(ownerId, sendId, { ...child.route, toolCallId: "spoofed" }, child.packet));
    assert.equal(f.packets.length, 1);
  } finally { await f.close(); }
});

test("multi-target partial failure and single failure preserve real error and ToolStatus semantics", async () => {
  const f = fixture(); await f.start();
  try {
    const args = { conversationIds: ["target", "other", "new"], text: "Task" };
    const multi = f.request("SendMessage", args, "multi");
    const raw = content(await multi.run(), multi.call);
    const deliveries = JSON.parse(raw).deliveries;
    assert.deepEqual(deliveries.map(x => x.conversationId), args.conversationIds);
    assert.deepEqual(deliveries[0], { conversationId: "target", value: receipt({ conversationId: "target", id: hash("multi", "target") }), error: null });
    assert.deepEqual(deliveries[1], { conversationId: "other", value: null, error: rejected });
    assert.equal(deliveries[2].value.inputId, hash("multi", "new"));
    assert.deepEqual(parser.project("SendMessage", args, parser.normalize(raw)).payload.deliveries, deliveries);
    const single = f.request("SendMessage", { conversationId: "other", text: "Task" }, "single");
    const errorRaw = content(await single.run(), single.call);
    assert.deepEqual(JSON.parse(errorRaw), { status: "error", value: null, error: rejected });
    assert.equal(parser.project("SendMessage", { conversationId: "other", text: "Task" }, parser.normalize(errorRaw)).payload.success, false);
  } finally { await f.close(); }
});

test("invalid model arguments cannot select sender, repository, duplicate targets or both target modes", async () => {
  const f = fixture(); await f.start();
  try {
    const invalid = [
      ["ListConversations", { repositoryPath: "forged" }],
      ["SendMessage", { conversationId: "target", text: "Task", sender: "forged" }],
      ["SendMessage", { conversationIds: ["target", "target"], text: "Task" }],
      ["SendMessage", { conversationId: "target", conversationIds: ["target"], text: "Task" }],
      ["SendMessage", { conversationId: "target", text: " " }],
    ];
    for (let i = 0; i < invalid.length; i++) {
      const req = f.request(...invalid[i], "invalid-" + i);
      const parsed = JSON.parse(content(await req.run(), req.call));
      assert.equal(parsed.status, "error");
      assert.equal(parsed.error.type, "validation_error");
    }
    assert.deepEqual(f.calls, []);
    assert.equal(f.packets.length, 1);
  } finally { await f.close(); }
});
