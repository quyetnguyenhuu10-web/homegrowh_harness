// Native Session -> real localhost gateway -> mocked upstream HTTP/SSE.
// The native TEST executable uses explicit memory-only credential resolution.
// No credentials, model requests or storage from the running app are accessed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createGateway } from "../../../plugins/codex_gateway/dist/backend/gateway.mjs";
import { cachePrefixFingerprint } from "../../../plugins/codex_gateway/dist/backend/request.mjs";

const root = resolve(import.meta.dirname, "../../..");
const executable = process.argv[2];
assert.ok(executable, "Supply the built sessions_v2_loop_gateway_probe executable");
const id = "native-loop-" + randomUUID();
const key = "fixture-key-" + randomUUID();
const temporaryBase = join(root, ".verify-codex-durable");
await mkdir(temporaryBase, { recursive: true });
const databaseRoot = await mkdtemp(join(temporaryBase, "native-loop-"));
await mkdir(join(databaseRoot, "project", id), { recursive: true });
const calls = [], children = new Set();
let gateway, endpoint, generation = 0, serial = 0;
const usage = { input_tokens: 8000, output_tokens: 16, total_tokens: 8016,
  input_tokens_details: { cached_tokens: 7168 } }; // mock report, not a live cache-hit claim
async function startGateway() {
  gateway = createGateway({ apiKey: key, port: 0, websocketMode: "off", cacheDatabaseRoot: databaseRoot,
    credentialManager: { load: async () => null, status: () => ({ activeAccountId: "fixture-account" }),
      access: async () => ({ token: "fixture-oauth", accountId: "fixture-account" }) },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const summary = JSON.stringify(body.input).includes("HH_LOOP_TEST_COMPACT");
      calls.push({ headers: options.headers, body, summary });
      const n = ++serial;
      if (!summary) generation++;
      const output = !summary && generation === 1 ? [{ type: "function_call", id: "fc_native_loop",
        call_id: "native-loop-call", name: "Execute", arguments: JSON.stringify({ calls: [
          { id: "list", tool: "ExtensionList", data: {} },
        ] }) }] : [{ type: "message", role: "assistant", phase: "final_answer", id: "msg_fixture_" + n,
          content: [{ type: "output_text", text: summary ? "compacted history" : "fixture completed" }] }];
      const events = [{ type: "response.created", response: { id: "resp_fixture_" + n } },
        ...output.filter(item => item.type === "message").map(item => ({
          type: "response.output_text.delta", delta: item.content[0].text, output_index: 0,
        })),
        ...output.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
        { type: "response.completed", response: { id: "resp_fixture_" + n, status: "completed", output, usage } }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream", "x-codex-turn-state": "private-route-" + n,
          "Set-Cookie": "__oailb=private-worker; Path=/; Max-Age=3600; Secure" },
      });
    } });
  endpoint = (await gateway.start()).endpoint + "?hh_conversation_id=" + id;
}
function native() {
  const process = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 30000 });
  children.add(process);
  let stderr = "";
  process.stderr.on("data", value => {
    stderr = (stderr + value).slice(-6000);
    if (globalThis.process.env.HH_LOOP_TEST_TRACE === "1") console.error(String(value));
  });
  const lines = createInterface({ input: process.stdout });
  return {
    async run(tools, transcript = true, model_id = "codex/gpt-5.6-luna") {
      const result = Promise.race([
        once(lines, "line").then(([line]) => JSON.parse(line)),
        once(process, "exit").then(([code]) => { throw Error(`Native exited (${code}): ${stderr}`); }),
      ]);
      process.stdin.write(JSON.stringify({ endpoint, key, tools, transcript, model_id, conversation_id: id,
        credential_signature: "hh-loop-test/" + randomUUID() }) + "\n");
      const reply = await result;
      assert.equal(reply.error, null, JSON.stringify(reply.error));
      return reply.value;
    },
    async close() {
      const exit = once(process, "exit"); process.stdin.end();
      const [code] = await exit;
      children.delete(process); lines.close();
      assert.equal(code, 0, stderr);
    },
  };
}
try {
  await startGateway();
  const firstNative = native();
  const first = await firstNative.run(true);
  assert.equal(first.requests, 3, "tool plus queued user continuations stay in one native loop");
  const firstCalls = calls.length;
  assert.equal(firstCalls, 5, "exactly three model Requests plus two compactions, without hidden retries");
  assert.equal(calls.filter(call => call.summary).length, 2);
  assert.equal(calls[0].headers["x-codex-turn-state"], undefined);
  assert.ok(calls.slice(1).every(call => call.headers["x-codex-turn-state"] === "private-route-1"),
    "loop identity must survive native steering, tool results and compaction");
  const nativeStarts = first.events.filter(event => event.type === "request_start");
  assert.equal(new Set(nativeStarts.map(event => event.data.turn_id)).size, 3);
  assert.ok(nativeStarts.every(event => event.data.loop_id === first.loop_id));
  assert.ok(calls.some(call => call.summary));
  assert.ok(calls.some(call => JSON.stringify(call.body.input).includes("native-loop-call")
    && JSON.stringify(call.body.input).includes("function_call_output")));
  await gateway.stop(); await startGateway();
  const second = await firstNative.run(false); // new registration, same native process
  assert.notEqual(second.loop_id, first.loop_id);
  assert.equal(calls[firstCalls].headers["x-codex-turn-state"], undefined,
    "new Session after gateway restart must not restore the previous loop token");
  assert.equal(calls[firstCalls].headers.Cookie, "__oailb=private-worker",
    "conversation cache-routing pin survives even though the new loop token resets");
  await firstNative.close();
  const restartedNative = native();
  const third = await restartedNative.run(false);
  assert.notEqual(third.loop_id, second.loop_id);
  assert.notEqual(third.loop_id, first.loop_id);
  assert.equal(calls.at(-1).headers["x-codex-turn-state"], undefined,
    "native process restart must not collide with a previous loop ID");
  await restartedNative.close();
  assert.ok(calls.every(call => call.headers["session-id"] === id && call.body.prompt_cache_key === id));
  assert.ok(calls.every(call => call.headers["x-hh-loop-id"] === undefined));
  assert.ok(calls.every(call => !JSON.stringify(call.body).includes(first.loop_id)));
  for (const model of ["codex/gpt-5.6-luna", "codex/gpt-6.1-sol"]) {
    generation = 0;
    const begin = calls.length;
    const nativeContext = native();
    const result = await nativeContext.run(true, false, model);
    await nativeContext.close();
    assert.equal(result.requests, 3);
    const loopCalls = calls.slice(begin);
    assert.equal(loopCalls.length, 5, "no extra model requests/retries for native-context compaction");
    assert.deepEqual(loopCalls.map(call => call.summary), [false, true, false, true, false]);
    for (const [index, call] of loopCalls.entries()) {
      assert.equal(call.body.reasoning.effort, "high");
      assert.equal(call.body.model, model.slice(6));
      assert.equal(cachePrefixFingerprint(call.body), cachePrefixFingerprint(loopCalls[0].body),
        "compaction must not alter developer/tool prefix or request options");
      if (!call.summary) continue;
      assert.deepEqual(call.body.input.at(-1), { role: "user",
        content: "HH_LOOP_TEST_COMPACT: summarize the history" });
      assert.ok(call.body.input.length > 1);
      assert.ok(!JSON.stringify(call.body.input).includes("<user>\\n"), "no rendered transcript");
      const toolResult = call.body.input.find(item => item.type === "function_call_output");
      if (index === 1) assert.equal(toolResult?.call_id, "native-loop-call",
        "summary request includes completed current tool results");
      assert.equal(call.headers["x-codex-turn-state"], loopCalls[1].headers["x-codex-turn-state"]);
    }
  }
  console.log("NATIVE_LOOP_GATEWAY_PASS: native-context and transcript compaction, Full/Lite prefix, tools, steering, loop identity and restart; no live provider calls");
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit"); child.kill(); await exit;
    }
  }
  await gateway?.stop();
  await rm(databaseRoot, { recursive: true, force: true });
}
