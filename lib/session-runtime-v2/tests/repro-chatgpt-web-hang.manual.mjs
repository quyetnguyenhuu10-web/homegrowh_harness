/* One-off end-to-end Session V2 Shell reproduction; run explicitly, not in npm test. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { RuntimeHost } from "../dist/runtime/host.public.js";
import { registerSession, declareRequest, startRequest, requestStatus,
  approveTool, completeRequest, closeSession } from "../dist/commands.js";

const root = resolve(import.meta.dirname, "../../..");
const executable = join(root, "executable/homegrowth_harness.exe");
const shellCommand = process.env.HH_REPRO_COMMAND ??
  "npm --prefix plugins/chatgpt-web test > .verify-chatgpt-web.log 2>&1; Get-Content .verify-chatgpt-web.log -Tail 18; exit $LASTEXITCODE";
const toolTimeoutMs = Number(process.env.HH_REPRO_TIMEOUT_MS ?? 75000);
const hostLoopback = process.env.HH_REPRO_HOST_LOOPBACK === "1";
const expectedExitCode = Number(process.env.HH_REPRO_EXPECT_EXIT_CODE ?? 0);
const networkAccess = process.env.HH_REPRO_NETWORK === "none" ? "none" : "internet_client";
const value = result => {
  assert.equal(result.error, null, String(result.error?.message ?? JSON.stringify(result.error)));
  return result.value;
};

test("actual Session V2 approveTool runs ChatGPT Web npm tests through Shell", {
  timeout: 110000,
  skip: process.platform !== "win32",
}, async t => {
  const signature = `hh/repro/chatgpt-web-${randomUUID()}`;
  const credential = operation => {
    const result = spawnSync(executable, ["--", "credential"], {
      input: JSON.stringify({ operation, signature,
        ...(operation === "set" ? { value: "synthetic-loopback-fixture" } : {}) }),
      encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  };
  const calls = [{ id: "shell-chatgpt-web-test", name: "Shell", arguments: {
    command: shellCommand, shell: "pwsh", description: "Reproduce ChatGPT Web test hang in Session V2",
    workdir: root,
  } }];
  const server = createServer(async (request, response) => {
    for await (const chunk of request) { void chunk; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {
      tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`);
  });
  const host = new RuntimeHost();
  let runtimeId, reader;
  const events = [];
  let signal;
  const ready = new Promise(resolveReady => { signal = resolveReady; });
  let commandId = 0n;
  const command = async (builder, ...args) => {
    const id = ++commandId;
    return value(await host.executeRuntimeCommand(runtimeId, id, value(builder(id, ...args))));
  };
  t.after(async () => {
    try {
      if (runtimeId !== undefined && host.hasRuntime(runtimeId)) await host.closeRuntime(runtimeId);
      await reader;
    } finally {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      credential("delete");
    }
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  credential("set");
  runtimeId = value(await host.openRuntime({ path: executable,
    arguments: ["--", "session_runtime_v2"] })).runtime_id;
  reader = (async () => {
    for (;;) {
      const received = await host.receiveRuntime(runtimeId);
      if (received.error !== null) { signal(received); return; }
      if (received.value === null) return;
      events.push(received.value);
      if (received.value.type === "request_finished" || received.value.type === "request_failed") signal(received);
    }
  })();
  const definitions = JSON.parse(await readFile(join(root, "package/tools/src/tool_groups/standard.json"), "utf8"))
    .filter(definition => definition.function.name === "Shell");
  assert.equal(definitions.length, 1);
  await command(registerSession, {
    model: { id: "chatgpt-web-shell-repro", url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
      credential_signature: signature },
    protocol: { registry_path: join(root, "configs/model_protocol.json") },
    conversation: { history: [], current: { messages: [{ role: "user", content: "repro" }] }, compaction_prompt: "" },
    tools: { definitions, result_timeout_ms: toolTimeoutMs },
    context: { limit_tokens: 100000n, compact_threshold_tokens: 90000n },
    runtime: { workspace_path: root, runtime_path: join(root, "configs/runtimev2.toml"),
      session_timeout_ms: 95000, network_access: networkAccess, host_loopback: hostLoopback },
  });
  await command(declareRequest);
  await command(startRequest);
  const finished = value(await ready);
  assert.equal(finished.type, "request_finished", JSON.stringify(finished.data));
  const before = (await command(requestStatus)).result;
  console.log("SESSION_V2_BEFORE_APPROVE", JSON.stringify(before, (_key, val) =>
    typeof val === "bigint" ? String(val) : val));
  const start = Date.now();
  const approved = (await command(approveTool, before.turn_id, 0)).result;
  console.log("SESSION_V2_APPROVE_ELAPSED_MS", Date.now() - start);
  console.log("SESSION_V2_AFTER_APPROVE", JSON.stringify(approved, (_key, val) =>
    typeof val === "bigint" ? String(val) : val));
  assert.equal(approved.tools_completed, 1);
  const toolResults = events.filter(event => event.source === "sessions_v2" && event.type === "tool_result");
  assert.equal(toolResults.length, 1);
  const result = JSON.parse(toolResults[0].data.result.content);
  const record = result.results?.[0];
  console.log("SESSION_V2_SHELL_RESULT", JSON.stringify({
    ok: record?.ok, error: record?.error, exitCode: record?.value?.metadata?.exitCode,
    output: record?.value?.output,
  }));
  assert.equal(record?.ok, true);
  assert.equal(record?.value?.metadata?.exitCode, expectedExitCode);
  await command(completeRequest, 1);
  await command(closeSession);
  value(await host.closeRuntime(runtimeId));
  await reader;
});
