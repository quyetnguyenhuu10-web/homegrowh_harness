import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RuntimeHost } from "../dist/session_api.public.js";
import { registerSession, declareRequest, startRequest, requestStatus,
    approveTool, completeRequest, closeSession } from "../dist/commands.js";

const root = resolve(import.meta.dirname, "../../..");
const executable = join(root, "executable/homegrowth_harness.exe");
const value = result => {
    assert.equal(result.error, null, JSON.stringify(result.error));
    return result.value;
};

test("native Session approves read/Shell and preserves a tool failure without crashing", {
    skip: process.platform !== "win32" || process.env.HH_TEST_NATIVE_TOOL_APPROVAL !== "1",
    timeout: 60000,
}, async t => {
    const workspace = await mkdtemp(join(tmpdir(), "hh-native-tool-approval-"));
    const signature = `hh/test/tool-approval-${randomUUID()}`;
    const credential = operation => {
        const result = spawnSync(executable, ["--", "credential"], {
            input: JSON.stringify({ operation, signature,
                ...(operation === "set" ? { value: "synthetic-loopback-fixture" } : {}) }),
            encoding: "utf8", windowsHide: true, timeout: 10000,
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr || result.stdout);
    };
    const calls = [
        { id: "read-ok", name: "read", arguments: { filePath: "fixture.txt" } },
        { id: "shell-ok", name: "Shell", arguments: {
            command: "echo NATIVE_SHELL_PASS", shell: "cmd", description: "Synthetic native approval fixture" } },
        { id: "read-missing", name: "read", arguments: { filePath: "missing.txt" } },
    ];
    const server = createServer(async (request, response) => {
        for await (const chunk of request) { void chunk; /* Consume only the synthetic request. */ }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {
            tool_calls: calls.map((call, index) => ({ index, id: call.id, type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) } })),
        } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`);
    });
    const host = new RuntimeHost();
    let runtimeId;
    let reader;
    const events = [];
    let signal;
    const ready = new Promise(resolveReady => { signal = resolveReady; });
    let commandId = 0n;
    const command = async (builder, ...args) => {
        const id = ++commandId;
        return value(await host.executeRuntimeCommand(runtimeId, id, value(builder(id, ...args))));
    };
    t.after(async () => {
        let closed;
        try {
            if (runtimeId !== undefined && host.hasRuntime(runtimeId)) {
                closed = await host.closeRuntime(runtimeId);
                assert.equal(host.hasRuntime(runtimeId), false);
            }
            await reader;
        } finally {
            server.closeAllConnections();
            await new Promise(done => server.close(done));
            credential("delete");
            await rm(workspace, { recursive: true, force: true });
        }
        if (closed !== undefined) value(closed);
    });
    await writeFile(join(workspace, "fixture.txt"), "NATIVE_READ_PASS\n");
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
        .filter(definition => ["read", "Shell"].includes(definition.function.name));
    await command(registerSession, {
        model: { id: "native-tool-fixture", url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
            credential_signature: signature, provider_id: "hh-stress", protocol_id: "mock_chat",
            transport_id: "http_sse" },
        protocol: { registry_path: join(root, "configs/model_protocol.json") },
        conversation: { history: [], current: { messages: [{ role: "user", content: "fixture" }] }, compaction_prompt: "" },
        tools: { definitions, result_timeout_ms: 15000 },
        context: { limit_tokens: 100000n, compact_threshold_tokens: 90000n },
        runtime: { workspace_path: workspace, runtime_path: join(root, "configs/runtimev2.toml"),
            session_timeout_ms: 45000, network_access: "none" },
    });
    await command(declareRequest);
    await command(startRequest);
    const finished = value(await ready);
    assert.equal(finished.type, "request_finished", JSON.stringify(finished.data));
    for (let index = 0; index < calls.length; ++index) {
        const before = (await command(requestStatus)).result;
        assert.equal(before.tools_completed, index);
        const approved = (await command(approveTool, before.turn_id, index)).result;
        assert.equal(approved.tools_completed, index + 1);
    }
    await command(completeRequest, 1);
    const closed = await command(closeSession);
    assert.equal(closed.state, "closed");
    const stopped = value(await host.closeRuntime(runtimeId));
    await reader;
    assert.equal(stopped.code, 0);
    assert.equal(host.hasRuntime(runtimeId), false);
    const results = events.filter(event => event.source === "sessions_v2" && event.type === "tool_result");
    assert.deepEqual(results.map(event => event.data.call_id), calls.map(call => call.id));
    const payloads = results.map(event => JSON.parse(event.data.result.content));
    assert.equal(payloads[0].results[0].ok, true);
    assert.match(JSON.stringify(payloads[0]), /NATIVE_READ_PASS/);
    assert.equal(payloads[1].results[0].ok, true);
    assert.match(JSON.stringify(payloads[1]), /NATIVE_SHELL_PASS/);
    assert.equal(payloads[2].results[0].ok, false);
    const error = payloads[2].results[0].error;
    assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
    assert.match(JSON.stringify(error), /missing\.txt/);
    assert.match(JSON.stringify(error), /ENOENT/);
    assert.equal(events.some(event => event.type === "request_failed"), false);
});
