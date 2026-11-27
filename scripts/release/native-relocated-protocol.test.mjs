import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, cp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeHost } from "../../lib/session-runtime-v2/dist/runtime/host.js";
import * as commands from "../../lib/session-runtime-v2/dist/commands.js";
import { sourceRoot, releasePaths } from "./audit.mjs";

const stringify = value => JSON.stringify(value, (_, part) =>
  typeof part === "bigint" ? part.toString() : part);
const checked = result => {
  assert.equal(result.error, null, stringify(result.error));
  return result.value;
};

test("Native Responses reads relocated owner rules before provider request, never the build checkout",
  { skip: process.platform !== "win32", timeout: 60000 }, async () => {
  const executable = join(releasePaths.nativeDir, "homegrowth_harness.exe");
  const temp = await mkdtemp(join(tmpdir(), "hh-relocated-native-"));
  const signature = "hh/test/relocated-protocol-" + randomUUID();
  const host = new RuntimeHost();
  let runtime, reader, credentialCreated = false;
  let requestCount = 0, replyObserved = false;
  const reply = "RELOCATED_PROTOCOL_PASS";
  // This endpoint intentionally matches no legacy URL routing suffix.
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      assert.equal(request.url, "/relocated-wire");
      assert.ok(JSON.parse(body).input);
      requestCount++;
      const item = { id: "msg_test", type: "message", role: "assistant",
        status: "completed", content: [{ type: "output_text", text: reply, annotations: [] }] };
      const frames = [
        { type: "response.output_text.delta", delta: reply, item_id: item.id, output_index: 0, content_index: 0 },
        { type: "response.output_item.done", item, output_index: 0 },
        { type: "response.completed", response: { id: "resp_test", status: "completed",
          output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
      ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""));
    } catch {
      response.writeHead(400).end();
    }
  });
  function credential(operation) {
    const result = spawnSync(executable, ["--", "credential"], {
      input: JSON.stringify({ operation, signature,
        ...(operation === "set" ? { value: "synthetic-fixture" } : {}) }),
      encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.equal(result.status, 0, "Synthetic fixture credential operation failed");
    assert.equal(JSON.parse(result.stdout).value, true, "Synthetic fixture credential operation rejected");
  }
  try {
    await cp(join(sourceRoot, "session-backend/configs"), join(temp, "configs"), { recursive: true });
    const registryPath = join(temp, "configs/model_protocol.json");
    const missingPath = join(temp, "configs/missing-tool-rules.json");
    const missing = JSON.parse(await readFile(registryPath, "utf8"));
    delete missing.protocols.mock_responses.tools_use;
    await writeFile(missingPath, JSON.stringify(missing));
    await new Promise((done, fail) => {
      server.once("error", fail); server.listen(0, "127.0.0.1", done);
    });
    credentialCreated = true;
    credential("set");
    runtime = checked(await host.openRuntime({ path: executable,
      arguments: ["--", "session_runtime_v2"] })).runtime_id;
    assert.equal(checked(await host.receiveRuntime(runtime)).kind, "ready");
    let signal;
    const finished = new Promise(resolve => { signal = resolve; });
    reader = (async () => {
      for (;;) {
        const result = await host.receiveRuntime(runtime);
        if (result.error) { signal(result); return; }
        const event = result.value;
        if (!event) return;
        if (stringify(event.data)?.includes(reply)) replyObserved = true;
        if (["request_finished", "request_retry_available", "request_failed"].includes(event.type)
            || ["provider_failed", "session_failed"].includes(event.kind)) signal(result);
      }
    })();
    let sequence = 0n;
    const command = (builder, ...args) => {
      const id = ++sequence;
      return host.executeRuntimeCommand(runtime, id, checked(builder(id, ...args)));
    };
    const config = {
      model: { id: "fixture", url: `http://127.0.0.1:${server.address().port}/relocated-wire`,
        credential_signature: signature, provider_id: "fixture", protocol_id: "mock_responses",
        transport_id: "http_sse" },
      protocol: { registry_path: registryPath },
      conversation: { history: [], current: { messages: [{ role: "user", content: "Synthetic fixture" }] },
        compaction_prompt: "" },
      tools: { definitions: [], result_timeout_ms: 5000 },
      context: { limit_tokens: 20000n, compact_threshold_tokens: 16000n },
      runtime: { runtime_path: join(sourceRoot, "configs/runtimev2.toml"), session_timeout_ms: 15000,
        tool_executor: { endpoint: "\\\\.\\pipe\\hh-session-tool-" + randomUUID(), address: "tool.execution" } },
    };
    const rejected = await command(commands.registerSession, { ...config, protocol: { registry_path: missingPath } });
    assert.ok(rejected.error, "missing tools_use must fail at registration");
    assert.equal(requestCount, 0);
    checked(await command(commands.registerSession, config));
    checked(await command(commands.declareRequest));
    checked(await command(commands.startRequest));
    let timer;
    try {
      const event = checked(await Promise.race([finished, new Promise((_, fail) => {
        timer = setTimeout(() => fail(Error("Native request deadline")), 20000);
      })]));
      assert.equal(event.type, "request_finished", stringify(event));
      assert.equal(requestCount, 1);
      assert.equal(replyObserved, true);
    } finally { clearTimeout(timer); }
    // The fixture stops at provider completion. No external tool executor or
    // real account is provisioned, and no CompleteRequest is sent.
  } finally {
    try {
      if (runtime !== undefined) { checked(await host.closeRuntime(runtime)); await reader; }
    } finally {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      try { if (credentialCreated) credential("erase"); }
      finally { await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
    }
  }
});
