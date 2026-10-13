import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PluginRegistry } from "@hh/plugin-loader";
import { plugin } from "../dist/index.js";
import { errorOf, valueOf } from "./support.mjs";

const fixturePath = fileURLToPath(new URL("./fixtures/runtime.mjs", import.meta.url));
const repositoryRuntimeConfig = fileURLToPath(new URL("../../../configs/runtime.toml", import.meta.url));
const protocolRegistry = fileURLToPath(new URL("../../../configs/model_protocol.json", import.meta.url));

async function settingsFor(t, executable) {
    const settings = path.join(path.dirname(fixturePath), `settings-${randomUUID()}.toml`);
    await writeFile(
        settings,
        `[runtime]\nregistry_mode = "reconcile"\nsession_runtime_executable = { path = ${JSON.stringify(executable.replaceAll("\\", "/"))} }\n`,
        "utf8",
    );
    t.after(() => unlink(settings).catch(() => {}));
    return settings;
}

async function credentialSettingsFor(t, executable) {
    const settings = path.join(path.dirname(fixturePath), `credential-settings-${randomUUID()}.toml`);
    await writeFile(
        settings,
        `[runtime]\nregistry_mode = "reconcile"\ncredential_executable = { path = ${JSON.stringify(executable.replaceAll("\\", "/"))} }\n`,
        "utf8",
    );
    t.after(() => unlink(settings).catch(() => {}));
    return settings;
}

function fixtureSpawn(t, args) {
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (_executable, originalArgs, options) => spawn(
        process.execPath, args(originalArgs), options,
    ));
    syncBuiltinESMExports();
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
}

test("cancel_session acknowledges IPC submission while a tool command is still pending", { timeout: 10000 }, async t => {
    fixtureSpawn(t, args => [fixturePath, ...args]);
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const settings = await settingsFor(t, fixturePath);
    const id = valueOf(valueOf(await loaded.call("open_runtime", settings))).runtime_id;
    t.after(async () => { await loaded.call("close_runtime", id); });
    assert.equal(valueOf(valueOf(await loaded.call("receive", id))).kind, "ready");

    // The fixture withholds this tool's response until the cancel request is
    // observed. A cancel API that waits for the executor would deadlock here.
    const pendingTool = loaded.call("approve_tool", id, 777n, 2n, 0n);
    const submitted = valueOf(valueOf(await loaded.call("cancel_session", id, 778n)));
    assert.deepEqual(submitted, { command_id: 778n, submitted: true });
    const cancelled = errorOf(valueOf(await pendingTool));
    assert.equal(cancelled.type, "cancelled");
    const started = valueOf(valueOf(await loaded.call("receive", id)));
    assert.equal(started.type, "cancel_started");
    assert.equal(started.data.command_id, 778n);
    assert.equal(valueOf(valueOf(await loaded.call("receive", id))).type, "command_failed");
    let completed = false;
    const terminal = loaded.call("receive", id).then(result => {
        completed = true;
        return valueOf(valueOf(result));
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    valueOf(valueOf(await loaded.call("request_status", id, 779n)));
    assert.equal((await terminal).type, "cancel_finished");
});

test("cancel_session failure reaches both existing event and error streams with original cleanup HHError", { timeout: 10000 }, async t => {
    fixtureSpawn(t, args => [fixturePath, ...args]);
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const id = valueOf(valueOf(await loaded.call("open_runtime", await settingsFor(t, fixturePath)))).runtime_id;
    t.after(async () => { await loaded.call("close_runtime", id); });
    valueOf(valueOf(await loaded.call("receive", id)));
    valueOf(valueOf(await loaded.call("cancel_session", id, 780n)));
    assert.equal(valueOf(valueOf(await loaded.call("receive", id))).type, "cancel_started");
    const failed = valueOf(valueOf(await loaded.call("receive", id)));
    assert.equal(failed.type, "cancel_failed");
    const error = valueOf(valueOf(await loaded.call("stream_error", id)));
    assert.equal(error, failed.data.error);
    assert.equal(error.source, "sandbox");
    assert.equal(error.data[0].code, 5);
});

test("real child process and IPC preserve command errors, get_error identity and independent streams", { timeout: 15000 }, async (t) => {
    fixtureSpawn(t, args => [fixturePath, ...args]);
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    await loaded.call("get_error");
    const settings = await settingsFor(t, fixturePath);
    const opened = valueOf(valueOf(await loaded.call("open_runtime", settings)));
    const id = opened.runtime_id;
    let closed = false;
    t.after(async () => {
        if (!closed) await plugin.invoke({ api: 12, input: { runtime_id: id } });
    });
    const ready = valueOf(valueOf(await loaded.call("receive", id)));
    assert.equal(ready.kind, "ready");
    assert.equal(ready.protocol_version, 3);
    const config = {
        model: { id: "fixture-model", url: "https://example.test", credential_signature: "fixture-key" },
        protocol: { registry_path: protocolRegistry },
        conversation: { history: [], current: { messages: [{ role: "user", content: "fixture" }] }, compaction_prompt: "" },
        tools: { definitions: [], result_timeout_ms: 1000 },
        context: { limit_tokens: 100n, compact_threshold_tokens: 60n },
        runtime: {
            session_timeout_ms: 1000, workspace_path: process.cwd(), settings_path: repositoryRuntimeConfig,
            filesystem_access: "none", network_access: "none", workspace_registry_mode: "reconcile",
        },
    };
    assert.equal(valueOf(valueOf(await loaded.call("register_session", id, 1n, config, true))).result.kind, 1);
    const commands = ["declare_request", "start_request", "request_status"];
    let commandId = 2n;
    for (const name of commands) {
        const result = valueOf(valueOf(await loaded.call(name, id, commandId++)));
        if (name === "declare_request") assert.equal(result.state, "request");
        if (name === "start_request") {
            assert.equal(result.state, "streaming");
            assert.equal(result.result.turn_id, 2);
        }
        if (name === "request_status") assert.equal(result.result.next_tool.ready, true);
    }

    const failed = valueOf(await loaded.call("approve_tool", id, commandId, 2n, 0n));
    const primary = errorOf(failed);
    assert.equal(primary.source, "sessions");
    assert.equal(primary.operation, "approve_tool");
    assert.equal(primary.causes[0].source, "provider");
    assert.equal(primary.causes[0].data[0].status_code, 429);
    assert.deepEqual(primary.causes[0].data[0].body, { original: ["provider", null, true] });
    assert.deepEqual(primary.data, [null, true, 12, "text", [1, { arbitrary: "JSON" }]]);
    assert.equal(valueOf(valueOf(await loaded.call("stream_error", id))), primary);
    const secondary = valueOf(valueOf(await loaded.call("stream_error", id)));
    assert.equal(secondary.source, "sandbox");
    assert.equal(secondary.operation, "release");
    assert.equal(secondary.data[0].code, 5);
    assert.equal(Object.hasOwn(secondary, "secondary"), false);
    const queued = valueOf(await loaded.call("get_error"));
    assert.equal(queued.length, 1);
    assert.equal(queued[0], primary);
    assert.deepEqual(valueOf(await loaded.call("get_error")), []);

    const events = [];
    for (let index = 0; index < commands.length + 3; index++) {
        events.push(valueOf(valueOf(await loaded.call("stream_event", id))));
    }
    const commandFailed = events.find(event => event[4] === "command_failed");
    const secondaryEvent = events.find(event => event[4] === "secondary_error");
    assert.equal(commandFailed[6].error, primary);
    assert.equal(secondaryEvent[6].error, secondary);
    assert.equal(secondaryEvent[2], "sessions");
    assert.equal(secondaryEvent[3], 4);
    assert.ok(secondaryEvent[0] > commandFailed[0]);

    const result = valueOf(valueOf(await loaded.call("close_runtime", id)));
    assert.deepEqual(result, { code: 0, signal: null });
    closed = true;
});

test("real missing executable returns original spawn code, path and arguments through Result/get_error", { timeout: 10000 }, async (t) => {
    await plugin.invoke({ api: 15 });
    const executable = path.join(path.dirname(fixturePath), `missing-${randomUUID()}.exe`);
    const settings = await settingsFor(t, executable);
    const error = errorOf(await plugin.invoke({ api: 9, input: { settings_path: settings } }));
    assert.equal(error.source, "session_api");
    assert.equal(error.operation, "open_runtime");
    assert.equal(error.type, "system_error");
    const native = error.data.find(data => data?.code === "ENOENT");
    assert.ok(native);
    assert.equal(native.path, executable.replaceAll("\\", "/"));
    assert.equal(typeof native.errno, "number");
    assert.equal(typeof native.stack, "string");
    assert.equal(native.spawnargs.length, 1);
    const queued = await plugin.invoke({ api: 15 });
    assert.equal(queued[0], error);
    assert.deepEqual(JSON.parse(JSON.stringify(error)), error);
});

test("mock child IPC rejects older and unknown protocol versions with the original ready packet", { timeout: 15000 }, async t => {
    for (const version of [1, 2, 4]) {
        await t.test(`protocol ${version}`, async t => {
            fixtureSpawn(t, args => [fixturePath, ...args, String(version)]);
            await plugin.invoke({ api: 15 });
            const settings = await settingsFor(t, fixturePath);
            const error = errorOf(await plugin.invoke({ api: 9, input: { settings_path: settings } }));
            assert.equal(error.operation, "open_runtime");
            assert.equal(error.type, "protocol_error");
            assert.equal(error.data[0].expected_protocol_version, 3);
            assert.equal(error.data[0].protocol_version, version);
            assert.equal(error.data[0].raw[6].protocol_version, version);
            assert.equal((await plugin.invoke({ api: 15 }))[0], error);
        });
    }
});

test("real exit before IPC connection reports its exact exit status and releases the listener", { timeout: 10000 }, async (t) => {
    fixtureSpawn(t, () => ["-e", "process.exitCode = 23"]);
    const settings = await settingsFor(t, "exit-fixture");
    const error = errorOf(await plugin.invoke({ api: 9, input: { settings_path: settings } }));
    assert.equal(error.operation, "open_runtime");
    assert.equal(error.type, "state_error");
    assert.equal(error.data[0].exit_code, 23);
    await plugin.invoke({ api: 15 });
});

test("set_credential sends the secret only through stdin and preserves credential errors", { timeout: 10000 }, async (t) => {
    const originalSpawn = childProcess.spawn;
    const executable = path.join(path.dirname(fixturePath), "credential-fixture.exe");
    const settings = await credentialSettingsFor(t, executable);
    let requestedExecutable = null;
    let requestedArgs = null;
    const nativeError = {
        source: "secrets",
        operation: "set",
        type: "validation_error",
        message: "fixture failure",
        data: [{ code: 7 }],
        causes: [],
    };
    const nativeSuccess = {
        source: "secrets",
        operation: "set",
        type: "success",
        message: "Secret stored successfully",
        data: [{ signature: "openai/default" }],
        causes: [],
    };
    const script = `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => raw += chunk);
process.stdin.on("end", () => {
    const input = JSON.parse(raw);
    if (input.operation !== "set" || input.signature !== "openai/default" || input.value !== "fixture-secret") {
        process.stdout.write(JSON.stringify({value:null,error:${JSON.stringify(nativeError)}}));
        return;
    }
    process.stdout.write(JSON.stringify({value:true,error:${JSON.stringify(nativeSuccess)}}));
});`;
    t.mock.method(childProcess, "spawn", (target, args, options) => {
        requestedExecutable = target;
        requestedArgs = args;
        return originalSpawn(process.execPath, ["-e", script], options);
    });
    syncBuiltinESMExports();
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });

    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    assert.equal(
        valueOf(valueOf(await loaded.call("set_credential", settings, "openai/default", "fixture-secret"))),
        true,
    );
    assert.equal(requestedExecutable, executable.replaceAll("\\", "/"));
    assert.deepEqual(requestedArgs, []);
    assert.equal(JSON.stringify(requestedArgs).includes("fixture-secret"), false);

    t.mock.restoreAll();
    syncBuiltinESMExports();
    const failureScript = `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify({ value: null, error: nativeError }))}));`;
    t.mock.method(childProcess, "spawn", (_target, _args, options) =>
        originalSpawn(process.execPath, ["-e", failureScript], options));
    syncBuiltinESMExports();
    const failed = valueOf(await loaded.call("set_credential", settings, "openai/default", "fixture-secret"));
    assert.deepEqual(errorOf(failed), nativeError);

    // A value-only success is the obsolete protocol. Reject it rather than
    // silently weakening the C++/TS six-field success envelope contract.
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const obsoleteScript = 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ value: true, error: null })));';
    t.mock.method(childProcess, "spawn", (_target, _args, options) =>
        originalSpawn(process.execPath, ["-e", obsoleteScript], options));
    syncBuiltinESMExports();
    const obsolete = valueOf(await loaded.call("set_credential", settings, "openai/default", "fixture-secret"));
    assert.equal(errorOf(obsolete).type, "protocol_error");
});
