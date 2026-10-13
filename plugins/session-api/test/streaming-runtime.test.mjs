import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm, copyFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PluginRegistry } from "@hh/plugin-loader";
import { runtimeRequirement } from "../dist/settings.js";
import { valueOf, errorOf } from "./support.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const runtime = path.join(root, "build/package/sessions/Release/session_runtime.exe");
const credential = path.join(root, "executable/credential.exe");
const enabled = process.env.HH_SESSION_RUNTIME_INTEGRATION === "1"
    && process.platform === "win32" && existsSync(runtime) && existsSync(credential);

const utfPath = (value) => value.replaceAll("\\", "/");
const definition = { type: "function", function: { name: "read", parameters: {
    type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false,
} } };
const shellDefinition = JSON.parse(await readFile(path.join(root, "package/tools/src/tool_definitions.json"), "utf8"))
    .find(tool => tool.function?.name === "Shell");
assert.ok(shellDefinition, "Native Shell definition missing");
assert.equal(Object.hasOwn(shellDefinition.function.parameters.properties, "timeout"), false);
const call = (index, args) => ({ index, id: `call-${index}`, type: "function", function: { name: "read", arguments: args } });
const delta = (calls) => ({ choices: [{ delta: { tool_calls: calls } }] });

function providerUsage(provider) {
    if (provider === "bonsai") return { timings: {
        cache_n: 60, prompt_n: 40, predicted_n: 10, prompt_ms: 1, prompt_per_token_ms: 1,
        prompt_per_second: 1, predicted_ms: 1, predicted_per_token_ms: 1, predicted_per_second: 1,
    } };
    return { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
        ...(provider === "deepseek" ? { prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 } : {}) } };
}

async function fixture(t, provider, options = {}) {
    const unique = randomUUID();
    const directory = path.join(root, "executable", `session-stream-test-${unique}`);
    const workspace = path.join(root, "tests", `session-stream-test-${unique}`);
    const configs = path.join(directory, "configs");
    const settings = path.join(configs, "settings.toml");
    const marker = path.join(workspace, "executions.jsonl");
    await mkdir(configs, { recursive: true });
    await mkdir(workspace);
    // Each test owns the complete runtime tree it asks refresh to update.
    const nodeSource = valueOf(await runtimeRequirement(path.join(root, "configs/runtime.toml"), "node_executable"));
    const binaries = {
        session_runtime_executable: runtime,
        credential_executable: credential,
        tool_runtime_executable: path.join(root, "executable/tool_runtime.exe"),
        node_executable: nodeSource,
        edit_file_executable: path.join(root, "executable/edit_file.exe"),
    };
    const binaryPaths = {};
    for (const [field, source] of Object.entries(binaries)) {
        const target = path.join(directory, path.basename(source));
        await copyFile(source, target);
        binaryPaths[field] = { path: utfPath(target) };
    }
    const toolsDirectory = path.join(directory, "tool_runtime_tools");
    // The fixture supplies its own standalone worker.mjs; it does not import
    // the packaged tool modules. Keep this directory empty so permissions
    // registration does not traverse thousands of unrelated dependency files.
    await mkdir(toolsDirectory);
    if (options.nativeShellCommand)
        await copyFile(path.join(root, "executable/shell_tool.exe"), path.join(directory, "shell_tool.exe"));
    const worker = path.join(directory, "worker.mjs");
    await writeFile(worker, `import fs from "node:fs";
let raw = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", s => raw += s);
process.stdin.on("end", () => { const request = JSON.parse(raw);
const value = { broker_pid: process.ppid, worker_pid: process.pid, call_id: request.toolCall.id, read_files: request.readFiles, text: "x".repeat(400) };
fs.appendFileSync("executions.jsonl", JSON.stringify(value) + "\\n");
if (request.toolCall.function.arguments.path === "hang") { setInterval(() => {}, 1000); return; }
if (request.toolCall.function.arguments.path === "slow") {
setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, result: { role: "tool", tool_call_id: request.toolCall.id,
content: JSON.stringify(value) }, readFiles: ["slow"] })), 350); return; }
process.stdout.write(JSON.stringify({ ok: true, result: { role: "tool", tool_call_id: request.toolCall.id,
content: JSON.stringify(value) }, readFiles: [request.toolCall.function.arguments.path] })); });\n`);
    const settingsFields = {
        executable_directory: { path: utfPath(directory), access: "read_only" },
        config_directory: { path: utfPath(configs), access: "read_only" },
        ...binaryPaths,
        tool_host: { path: utfPath(worker) },
        tool_runtime_tools: { path: utfPath(toolsDirectory) },
    };
    await writeFile(settings, '[runtime]\nregistry_mode = "refresh"\n' + Object.entries(settingsFields)
        .map(([key, value]) => `${key} = { ${Object.entries(value).map(([name, item]) => `${name} = ${JSON.stringify(item)}`).join(", ")} }\n`).join("")
        + (options.nativeShellCommand ? `\n[runtime.native_tools]\nShell = { path = ${JSON.stringify(utfPath(path.join(directory, "shell_tool.exe")))} }\n` : ""));
    const signature = `hh-test/streaming/${unique}`;
    const saved = spawnSync(credential, [], { input: JSON.stringify({ operation: "set", signature, value: "local-fixture-key" }), encoding: "utf8" });
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(JSON.parse(saved.stdout).error?.type, "success",
        "Credential executable did not confirm storage");
    let firstResponse;
    const bodies = [];
    const requests = new EventEmitter();
    const server = createServer(async (request, response) => {
        try {
            let raw = "";
            for await (const chunk of request) raw += chunk;
            bodies.push(JSON.parse(raw));
            response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (bodies.length === 1) {
                firstResponse = response;
                const first = options.nativeShellCommand
                    ? { ...call(0, ""), function: { name: "Shell", arguments: JSON.stringify({
                        command: options.nativeShellCommand, description: "Native Shell timeout test",
                        shell: process.platform === "win32" ? "cmd" : "sh",
                    }) } }
                    : call(0, '{"path":');
                response.write(`data: ${JSON.stringify(delta([first,
                    call(1, JSON.stringify({ path: options.hangSecond ? "hang" : "second" }))]))}\n\n`);
            } else {
                response.end(`data: ${JSON.stringify(providerUsage(provider))}\n\ndata: [DONE]\n\n`);
            }
            requests.emit("request");
        } catch (error) { response.destroy(error); }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const api = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const id = valueOf(valueOf(await api.call("open_runtime", settings))).runtime_id;
    const ready = valueOf(valueOf(await api.call("receive", id)));
    assert.equal(ready.kind, "ready");
    assert.equal(ready.protocol_version, 3);
    let nextId = 1n;
    const invoke = async (name, ...args) => {
        if (process.env.HH_STREAM_TEST_TRACE === "1") process.stderr.write(`begin ${name}\n`);
        const result = valueOf(await api.call(name, id, nextId++, ...args));
        if (process.env.HH_STREAM_TEST_TRACE === "1") process.stderr.write(`end ${name}\n`);
        return result;
    };
    const command = async (name, ...args) => valueOf(await invoke(name, ...args));
    const events = [];
    const changes = new EventEmitter();
    let version = 0, pumpFailure, pumpClosed = false;
    const notify = () => { ++version; changes.emit("change"); };
    const pump = (async () => {
        try {
            for (;;) {
                const raw = valueOf(valueOf(await api.call("stream_event", id)));
                if (raw === null) { pumpClosed = true; notify(); break; }
                events.push(raw);
                if (raw[2] === "sessions" && ["tool_ready", "request_finished", "request_failed"].includes(raw[4])) notify();
            }
        } catch (error) { pumpFailure = error; notify(); throw error; }
    })();
    pump.catch(() => {});
    const waitChange = async previous => {
        if (pumpFailure) throw pumpFailure;
        if (pumpClosed) assert.fail("Runtime event stream closed while waiting");
        if (version !== previous) return;
        await once(changes, "change", { signal: AbortSignal.timeout(6000) });
    };
    const waitEvent = async predicate => {
        for (;;) {
            const observed = version;
            const event = events.find(predicate);
            if (event) return event;
            await waitChange(observed);
        }
    };
    let closed = false;
    t.after(async () => {
        if (!closed) await api.call("close_runtime", id);
        firstResponse?.end();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await pump;
        const erased = spawnSync(credential, [], { input: JSON.stringify({ operation: "erase", signature }), encoding: "utf8" });
        assert.equal(erased.status, 0, erased.stderr);
        assert.equal(JSON.parse(erased.stdout).error?.type, "success",
            "Credential executable did not confirm erasure");
        for (const target of [directory, workspace]) {
            assert.ok(path.resolve(target).startsWith(path.resolve(root) + path.sep));
            await rm(target, { recursive: true, force: true });
        }
    });
    const config = {
        model: {
            id: "fixture-model",
            url: `http://127.0.0.1:${server.address().port}${provider === "bonsai" ? "/bonsai" : "/v1/chat/completions"}`,
            credential_signature: signature,
        },
        protocol: { registry_path: path.join(root, "configs/model_protocol.json") },
        conversation: {
            history: [], current: { messages: [{ role: "user", content: "fixture prompt" }] }, compaction_prompt: "",
        },
        tools: {
            definitions: options.nativeShellCommand ? [definition, shellDefinition] : [definition],
            result_timeout_ms: options.toolTimeout ?? 30000,
        },
        context: { limit_tokens: 64000, compact_threshold_tokens: 63000 },
        runtime: {
            session_timeout_ms: -1, workspace_path: workspace, settings_path: settings,
            filesystem_access: "read_write", network_access: "none", workspace_registry_mode: "refresh",
        },
    };
    await command("register_session", config, true);
    await command("declare_request");
    const started = await command("start_request");
    assert.equal(started.state, "streaming");
    const turn = started.result.turn_id;
    const status = async () => (await command("request_status")).result;
    const until = async (predicate) => {
        for (;;) {
            const observed = version;
            const current = await status();
            if (predicate(current)) return current;
            await waitChange(observed);
        }
    };
    const records = async () => {
        try { return (await readFile(marker, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
        catch (error) { if (error.code === "ENOENT") return []; throw error; }
    };
    const startLoop = async () => {
        bodies.length = 0;
        firstResponse = undefined;
        const prompt = path.join(workspace, "loop-prompt.txt");
        const input = path.join(workspace, "loop-input.json");
        await writeFile(prompt, "");
        // sessions_loop.exe is a separate legacy CLI; keep its input adapter here.
        // The Session plugin above always receives the canonical V2 config.
        const loopInput = {
            provider, endpoint: config.model.url, model_id: config.model.id,
            credential_signature: config.model.credential_signature,
            history: config.conversation.history, session_current: config.conversation.current,
            tool_definitions: config.tools.definitions, tool_result_timeout_ms: config.tools.result_timeout_ms,
            context_limit: config.context.limit_tokens, compact_threshold: config.context.compact_threshold_tokens,
            workspace_path: config.runtime.workspace_path, settings_path: config.runtime.settings_path,
            filesystem_access: config.runtime.filesystem_access, network_access: config.runtime.network_access,
            workspace_registry_mode: config.runtime.workspace_registry_mode,
            session_timeout_ms: config.runtime.session_timeout_ms,
            apply: true, compaction_prompt_path: prompt,
        };
        await writeFile(input, JSON.stringify(loopInput));
        const requested = once(requests, "request", { signal: AbortSignal.timeout(6000) });
        requested.catch(() => {});
        const child = spawn(path.join(root, "build/package/sessions/Release/sessions_loop.exe"), [input], {
            cwd: root, windowsHide: true,
        });
        let stdout = "", stderr = "";
        child.stdout.setEncoding("utf8").on("data", value => stdout += value);
        child.stderr.setEncoding("utf8").on("data", value => stderr += value);
        const exit = new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
        });
        exit.catch(() => {});
        t.after(async () => {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin?.end();
                child.stdout?.destroy();
                child.stderr?.destroy();
                child.unref();
                assert.fail("Loop process remained alive after graceful test cleanup");
            }
            await exit.catch(() => {});
        });
        const started = Promise.race([requested, exit.then(result => {
            assert.fail("Loop exited before sending a request: " + JSON.stringify(result));
        })]);
        started.catch(() => {});
        return { exit, requested: started };
    };
    return { api, id, command, invoke, turn, status, until, waitEvent, events, bodies, records, startLoop,
        send: packet => firstResponse.write(`data: ${JSON.stringify(packet)}\n\n`),
        finish: () => firstResponse.end(`data: ${JSON.stringify(providerUsage(provider))}\n\ndata: [DONE]\n\n`),
        close: async () => { assert.equal((await command("close")).state, "closed"); valueOf(valueOf(await api.call("close_runtime", id))); closed = true; await pump; } };
}

for (const provider of ["openai", "deepseek", "bonsai"]) {
    test(`streaming permits, persistent broker and usage checkpoints: ${provider}`, { skip: !enabled, timeout: 60000 }, async t => {
        const f = await fixture(t, provider);
        const waiting = await f.until(s => s.tools_seen === 2);
        assert.equal(waiting.next_tool.tool_index, 0);
        assert.equal(waiting.next_tool.ready, false);
        assert.equal(errorOf(await f.invoke("approve_tool", f.turn, 0)).type, "validation_error");
        assert.equal(errorOf(await f.invoke("approve_tool", f.turn, 1)).type, "validation_error");
        assert.equal(errorOf(await f.invoke("complete_request", f.turn)).type, "validation_error");
        f.send(delta([{ index: 0, function: { arguments: '"first"}' } }]));
        const ready = await f.until(s => s.next_tool?.ready === true);
        await delay(80);
        assert.deepEqual(await f.records(), [], "Parsing a ready call executed a tool without an IPC permit");
        const approved = await f.command("approve_tool", f.turn, 0);
        assert.equal(approved.result.model_finished, false, "Tool waited for the whole model stream");
        assert.equal(approved.result.tools_completed, 1);
        assert.ok(approved.result.context_usage > ready.context_usage);
        const resultEstimate = approved.result.context_usage - ready.context_usage;
        assert.equal((await f.records()).length, 1);
        assert.equal(errorOf(await f.invoke("approve_tool", f.turn, 0)).type, "validation_error");
        assert.equal(errorOf(await f.invoke("approve_tool", BigInt(f.turn) + 1n, 1)).type, "validation_error");
        f.finish();
        const finished = await f.until(s => s.model_finished);
        assert.equal(finished.checkpoint_exact, true);
        assert.equal(finished.tools_completed, 1);
        assert.equal(finished.context_usage, 110 + resultEstimate, "Checkpoint reset or double-counted earlier tool results");
        await delay(80);
        assert.equal((await f.records()).length, 1, "Stream completion approved the remaining tool");
        assert.equal(errorOf(await f.invoke("complete_request", f.turn)).type, "validation_error");
        const second = await f.command("approve_tool", f.turn, 1);
        assert.equal(second.result.tools_completed, 2);
        assert.ok(second.result.context_usage > finished.context_usage);
        const records = await f.records();
        assert.deepEqual(records.map(r => r.call_id), ["call-0", "call-1"]);
        assert.equal(records[0].broker_pid, records[1].broker_pid, "Broker process was restarted between tools");
        assert.deepEqual(records[0].read_files, []);
        assert.deepEqual(records[1].read_files, ["first"], "Broker lost read state between approved tools");
        assert.equal((await f.command("complete_request", f.turn)).state, "request");
        const nextStage = await f.command("declare_request");
        assert.equal(nextStage.result.context_usage, second.result.context_usage);
        const next = await f.command("start_request");
        await f.until(s => s.model_finished);
        assert.deepEqual(f.bodies[0].messages, [{ role: "user", content: "fixture prompt" }], "In-flight input was mutated");
        const messages = f.bodies[1].messages;
        assert.deepEqual(messages[1].tool_calls.map(c => c.id), ["call-0", "call-1"]);
        assert.deepEqual(messages.slice(2).map(m => m.tool_call_id), ["call-0", "call-1"]);
        assert.equal((await f.command("complete_request", next.result.turn_id)).state, "finished");
        await f.close();
        assert.equal(f.events.filter(e => e[4] === "tool_ready").length, 2, "Ready events were duplicated");
        assert.equal(f.events.filter(e => e[4] === "tool_result").length, 2);
        for (const event of f.events.filter(e => e[4] === "tool_result")) {
            const item = JSON.parse(event[6].result.content).results[0];
            assert.equal(item.error, null, JSON.stringify(item.error));
            assert.ok(item.value.broker_pid > 0);
        }
        assert.ok(f.events.some(e => e[4] === "context_usage" && e[6].tools_completed === 1 && e[6].checkpoint_exact === false));
    });
}

test("loop uses streaming permits and keeps one broker for its tools", { skip: !enabled, timeout: 60000 }, async t => {
    const f = await fixture(t, "openai");
    await f.until(s => s.tools_seen === 2);
    await f.close();
    const running = await f.startLoop();
    await running.requested;
    assert.equal(f.bodies.length, 1, "Loop did not start a model request");
    f.send(delta([{ index: 0, function: { arguments: '"first"}' } }]));
    f.finish();
    const exited = await running.exit;
    assert.equal(exited.code, 0, exited.stderr);
    const records = await f.records();
    assert.deepEqual(records.map(record => record.call_id), ["call-0", "call-1"], JSON.stringify(exited));
    assert.equal(records[0].broker_pid, records[1].broker_pid);
    assert.deepEqual(records[1].read_files, ["first"]);
    assert.equal(f.bodies.length, 2);
    assert.deepEqual(f.bodies[1].messages
        .filter(message => message.role === "assistant")
        .flatMap(message => message.tool_calls ?? []).map(item => item.id), ["call-0", "call-1"]);
    assert.deepEqual(f.bodies[1].messages
        .filter(message => message.role === "tool").map(item => item.tool_call_id), ["call-0", "call-1"]);
});

test("loop wakes on a model failure while the queue head is incomplete", { skip: !enabled, timeout: 15000 }, async t => {
    const f = await fixture(t, "openai");
    await f.until(s => s.tools_seen === 2);
    await f.close();
    const running = await f.startLoop();
    await running.requested;
    f.send(delta([{ index: 1, function: { arguments: '{}' } }]));
    const exited = await running.exit;
    assert.notEqual(exited.code, 0, JSON.stringify(exited));
    assert.match(exited.stderr, /parse_tool_stream/);
    assert.match(exited.stderr, /protocol_error/);
    assert.deepEqual(await f.records(), [], "Waiting for a request failure permitted a tool");
});

test("close cancels a model stream and releases an idle persistent broker", { skip: !enabled, timeout: 15000 }, async t => {
    const f = await fixture(t, "openai");
    await f.until(s => s.tools_seen === 2);
    f.send(delta([{ index: 0, function: { arguments: '"first"}' } }]));
    await f.until(s => s.next_tool?.ready);
    await f.command("approve_tool", f.turn, 0);
    assert.equal((await f.records()).length, 1);
    const before = Date.now();
    await f.close();
    assert.ok(Date.now() - before < 5000, "Closing an active stream did not cancel it promptly");
    assert.equal((await f.records()).length, 1);
});

test("malformed arguments become an error result at EOF and do not stop the next approved tool", { skip: !enabled, timeout: 30000 }, async t => {
    const f = await fixture(t, "openai");
    await f.until(s => s.tools_seen === 2);
    f.finish();
    const finished = await f.until(s => s.model_finished);
    assert.equal(finished.next_tool.ready, true);
    await f.command("approve_tool", f.turn, 0);
    assert.deepEqual(await f.records(), [], "Invalid arguments reached the tool worker");
    await f.command("approve_tool", f.turn, 1);
    assert.equal((await f.records()).length, 1);
    assert.equal((await f.command("complete_request", f.turn)).state, "request");
    await f.close();
    const results = f.events.filter(e => e[4] === "tool_result").map(e => e[6].result);
    assert.deepEqual(results.map(r => r.tool_call_id), ["call-0", "call-1"]);
    const error = JSON.parse(results[0].content).results[0].error;
    assert.equal(error.source, "tool_runtime");
    assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
    assert.ok(error.data.some(d => d && d.id === 101 && typeof d.byte === "number"), JSON.stringify(error));
    assert.equal(JSON.parse(results[1].content).results[0].error, null);
});

test("a call changing after readiness fails the request and is never executed again", { skip: !enabled, timeout: 15000 }, async t => {
    const f = await fixture(t, "openai");
    await f.until(s => s.tools_seen === 2);
    f.send(delta([{ index: 0, function: { arguments: '"first"}' } }]));
    await f.until(s => s.next_tool?.ready);
    await f.command("approve_tool", f.turn, 0);
    f.send(delta([{ index: 0, function: { arguments: '{}' } }]));
    const notification = await f.waitEvent(e => e[2] === "sessions" && e[4] === "request_failed");
    assert.equal(notification[6].turn_id, f.turn);
    assert.deepEqual(Object.keys(notification[6].error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
    const failure = errorOf(await f.invoke("request_status"));
    assert.deepEqual(notification[6].error, failure, "Failure notification changed the original error tree");
    const errors = [];
    const visit = error => { errors.push(error); error.causes.forEach(visit); };
    visit(failure);
    const original = errors.find(e => e.operation === "parse_tool_stream" && e.type === "protocol_error");
    assert.ok(original);
    assert.equal(original.data[0].tool_index, 0);
    assert.equal((await f.records()).length, 1);
});

test("tool timeout returns a structured tool result, continues with the next tool and reaches the model", { skip: !enabled, timeout: 45000 }, async t => {
    const f = await fixture(t, "openai", { toolTimeout: 5000 });
    await f.until(s => s.tools_seen === 2);
    f.send(delta([{ index: 0, function: { arguments: '"hang"}' } }]));
    await f.until(s => s.next_tool?.ready);
    f.finish();
    const afterTimeout = await f.command("approve_tool", f.turn, 0);
    assert.equal(afterTimeout.state, "streaming");
    assert.equal(afterTimeout.result.tools_completed, 1);
    const timeoutEvent = await f.waitEvent(e => e[2] === "sessions" && e[4] === "tool_result"
        && e[6].call_id === "call-0");
    const timeoutResult = JSON.parse(timeoutEvent[6].result.content);
    assert.equal(timeoutResult.call_id, "call-0");
    assert.equal(timeoutResult.results[0].ok, false);
    assert.equal(timeoutResult.results[0].error.type, "timeout");
    assert.equal(timeoutResult.results[0].error.data[0].timeout_ms, 5000);
    assert.deepEqual(Object.keys(timeoutResult.results[0].error).sort(),
        ["causes", "data", "message", "operation", "source", "type"]);
    assert.equal(f.events.some(e => e[2] === "sessions" && e[4] === "failed"), false);

    const second = await f.command("approve_tool", f.turn, 1);
    assert.equal(second.result.tools_completed, 2);
    const succeeded = await f.waitEvent(e => e[2] === "sessions" && e[4] === "tool_result"
        && e[6].call_id === "call-1");
    assert.equal(JSON.parse(succeeded[6].result.content).results[0].ok, true);
    await f.until(s => s.model_finished);
    assert.equal((await f.command("complete_request", f.turn)).state, "request");
    await f.command("declare_request");
    const next = await f.command("start_request");
    await f.until(s => s.model_finished);
    const nextMessages = f.bodies[1].messages;
    const toolResults = nextMessages.filter(m => m.role === "tool");
    assert.deepEqual(toolResults.map(m => m.tool_call_id), ["call-0", "call-1"]);
    assert.equal(JSON.parse(toolResults[0].content).results[0].error.type, "timeout");
    assert.equal((await f.command("complete_request", next.result.turn_id)).state, "finished");

    const records = await f.records();
    assert.equal(records.length, 2, "Timeout fixture did not reach the active child");
    assert.notEqual(records[0].broker_pid, records[1].broker_pid,
        "A timed-out broker was reused for the next tool");
    for (const pid of [records[0].broker_pid, records[0].worker_pid]) {
        const check = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }`]);
        assert.equal(check.status, 0, `Process ${pid} is still running`);
    }
    await f.close();
});

test("tool_result_timeout_ms=-1 waits for a slow tool and forwards its successful result to model", { skip: !enabled, timeout: 30000 }, async t => {
    const f = await fixture(t, "openai", { toolTimeout: -1 });
    await f.until(s => s.tools_seen === 2);
    f.send(delta([{ index: 0, function: { arguments: '"slow"}' } }]));
    await f.until(s => s.next_tool?.ready);
    f.finish();
    const startedAt = Date.now();
    const first = await f.command("approve_tool", f.turn, 0);
    assert.ok(Date.now() - startedAt >= 300, "Shell result wait unexpectedly returned early");
    assert.equal(first.state, "streaming");
    assert.equal(first.result.tools_completed, 1);
    const second = await f.command("approve_tool", f.turn, 1);
    assert.equal(second.result.tools_completed, 2);
    await f.until(s => s.model_finished);
    assert.equal((await f.command("complete_request", f.turn)).state, "request");
    await f.command("declare_request");
    const next = await f.command("start_request");
    await f.until(s => s.model_finished);
    const messages = f.bodies[1].messages;
    const toolResults = messages.filter(m => m.role === "tool");
    assert.deepEqual(toolResults.map(m => m.tool_call_id), ["call-0", "call-1"]);
    assert.equal(JSON.parse(toolResults[0].content).results[0].ok, true);
    assert.equal(JSON.parse(toolResults[1].content).results[0].ok, true);
    assert.equal((await f.command("complete_request", next.result.turn_id)).state, "finished");
    await f.close();
});

for (const timeoutMs of [-1, 5000]) {
    test(`native C++ Shell is controlled only by Session tool_result_timeout_ms=${timeoutMs}`,
        { skip: !enabled, timeout: 30000 }, async t => {
            const command = process.platform === "win32"
                ? timeoutMs === -1
                    ? "echo NATIVE_SHELL_DONE"
                    : "for /L %i in (1,1,99999999) do @rem"
                : timeoutMs === -1
                    ? "sleep 0.4; echo NATIVE_SHELL_DONE"
                    : "sleep 4; echo NATIVE_SHELL_DONE";
            const f = await fixture(t, "openai", { toolTimeout: timeoutMs, nativeShellCommand: command });
            await f.until(s => s.tools_seen === 2 && s.next_tool?.ready);
            f.finish();
            const result = await f.command("approve_tool", f.turn, 0);
            assert.equal(result.state, "streaming");
            assert.equal(result.result.tools_completed, 1);
            const firstEvent = await f.waitEvent(e => e[2] === "sessions" && e[4] === "tool_result"
                && e[6].call_id === "call-0");
            const first = JSON.parse(firstEvent[6].result.content).results[0];
            assert.equal(first.ok, timeoutMs === -1);
            if (timeoutMs === -1) {
                assert.match(first.value.output, /NATIVE_SHELL_DONE/);
                assert.equal(first.value.metadata.timedOut, false);
            } else {
                assert.equal(first.error.type, "timeout");
                assert.equal(first.error.data[0].timeout_ms, timeoutMs);
            }
            const second = await f.command("approve_tool", f.turn, 1);
            assert.equal(second.result.tools_completed, 2);
            assert.equal((await f.command("complete_request", f.turn)).state, "request");
            await f.command("declare_request");
            const next = await f.command("start_request");
            await f.until(s => s.model_finished);
            const received = f.bodies[1].messages.filter(message => message.role === "tool");
            assert.deepEqual(received.map(message => message.tool_call_id), ["call-0", "call-1"]);
            assert.equal(JSON.parse(received[0].content).results[0].ok, timeoutMs === -1);
            assert.equal(JSON.parse(received[1].content).results[0].ok, true, JSON.stringify(received));
            assert.equal((await f.command("complete_request", next.result.turn_id)).state, "finished");
            await f.close();
        });
}
