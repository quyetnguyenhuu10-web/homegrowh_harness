import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PluginRegistry } from "@hh/plugin-loader";
import { normalizeError } from "../dist/error.js";
import { errorOf, valueOf } from "./support.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const runtime = path.join(root, "build/package/sessions/Release/session_runtime.exe");
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const enabled = process.env.HH_SESSION_RUNTIME_INTEGRATION === "1"
    && process.platform === "win32" && existsSync(runtime);

function session(index, settings) {
    return {
        credential_signature: `hh-test/batch/${index}`, history: [],
        session_current: { messages: [{ role: "user", content: `session ${index}` }] }, tool_definitions: [],
        provider: "openai", endpoint: "http://127.0.0.1/", model_id: "fixture-model",
        context_limit: 64000, compact_threshold: 63000, tool_result_timeout_ms: 1000, session_timeout_ms: -1,
        compaction_prompt: "", workspace_path: root, settings_path: settings,
        sandbox_config: { read_only: [], read_write: [], network: "none" },
    };
}

async function open(t) {
    const directory = path.join(fixtures, `batch-runtime-${randomUUID()}`);
    const artifactDirectory = path.join(directory, "artifacts");
    const configDirectory = path.join(directory, "configs");
    const settings = path.join(configDirectory, "runtime.toml");
    let id;
    let api;
    t.after(async () => {
        const failures = [];
        if (id !== undefined) {
            try { valueOf(valueOf(await api.call("close_runtime", id))); }
            catch (error) { failures.push(normalizeError(error, "test_batch_runtime_close", "system_error")); }
        }
        assert.ok(path.resolve(directory).startsWith(path.resolve(fixtures) + path.sep));
        try { await rm(directory, { recursive: true, force: true }); }
        catch (error) { failures.push(normalizeError(error, "test_batch_fixture_cleanup", "system_error", [{ path: directory }])); }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw normalizeError(new AggregateError(failures, "Batch fixture cleanup failed"),
            "test_batch_fixture_cleanup", "system_error");
    });
    try {
        await mkdir(path.join(artifactDirectory, "tools"), { recursive: true });
        await mkdir(configDirectory);
        for (const name of ["tool_runtime.exe", "node.exe", "edit_file.exe", "tools/tool_host.js"]) {
            await writeFile(path.join(artifactDirectory, name), "unused runtime fixture");
        }
        const utfPath = value => value.replaceAll("\\", "/");
        const entries = {
            executable_directory: { path: utfPath(artifactDirectory), access: "read_only" },
            config_directory: { path: utfPath(configDirectory), access: "read_only" },
            session_runtime_executable: { path: utfPath(path.join(root, "executable/session_runtime.exe")) },
            credential_executable: { path: utfPath(path.join(root, "executable/credential.exe")) },
            tool_runtime_executable: { path: utfPath(path.join(artifactDirectory, "tool_runtime.exe")) },
            node_executable: { path: utfPath(path.join(artifactDirectory, "node.exe")) },
            edit_file_executable: { path: utfPath(path.join(artifactDirectory, "edit_file.exe")) },
            tool_host: { path: utfPath(path.join(artifactDirectory, "tools/tool_host.js")) },
            tool_runtime_tools: { path: utfPath(path.join(artifactDirectory, "tools")) },
        };
        await writeFile(settings, '[runtime]\nregistry_mode = "refresh"\n' + Object.entries(entries).map(([field, entry]) =>
            `${field} = { ${Object.entries(entry).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ")} }\n`).join(""));
    } catch (error) {
        throw normalizeError(error, "test_batch_fixture_write", "system_error", [{ path: directory }]);
    }
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    api = { async call(name, ...args) {
        if (process.env.HH_BATCH_TEST_TRACE === "1") t.diagnostic(`begin ${name}`);
        const result = await loaded.call(name, ...args);
        if (process.env.HH_BATCH_TEST_TRACE === "1") t.diagnostic(`end ${name}`);
        return result;
    } };
    id = valueOf(valueOf(await api.call("open_runtime", settings))).runtime_id;
    return { api, id, settings };
}

test("native batch registers sessions without filesystem dependencies and routes each selector", {
    skip: !enabled, timeout: 15000,
}, async t => {
    const { api, id, settings } = await open(t);
    const registered = valueOf(valueOf(await api.call("register_session", id, 1n, {
        sessions: [session(0, settings), session(1, settings)], workspaces: [],
    })));
    assert.equal(registered.state, "registering");
    assert.deepEqual(registered.result.sessions.map(item => [BigInt(item.session_id), item.state]), [[0n, "registering"], [1n, "registering"]]);
    for (const index of [0n, 1n]) {
        const ready = valueOf(valueOf(await api.call("receive", id, index)));
        assert.equal(ready.kind, "session_ready");
        assert.equal(BigInt(ready.session_id), index);
        const declared = valueOf(valueOf(await api.call("declare_request", id, 2n + index, index)));
        assert.equal(declared.state, "request");
        assert.equal(BigInt(declared.session_id), index);
        let event;
        do { event = valueOf(valueOf(await api.call("receive", id, index))); }
        while (event?.kind !== "command_finished");
        assert.equal(BigInt(event.session_id), index);
        assert.ok(event.references.some(reference => reference.type === "session_id" && reference.value === String(index)));
    }
    const failed = errorOf(valueOf(await api.call("declare_request", id, 4n, 2n)));
    assert.equal(valueOf(valueOf(await api.call("stream_error", id, 2n))), failed);
    const closed = valueOf(valueOf(await api.call("close", id, 5n)));
    assert.equal(closed.state, "closed");
    assert.deepEqual(closed.result.sessions.map(item => BigInt(item.session_id)), [0n, 1n]);
    for (const result of closed.result.sessions) {
        assert.ok(Array.isArray(result.history));
        assert.ok(Object.hasOwn(result, "usage"));
    }
});

test("native registration reports each workspace error through its own session command and event", {
    skip: !enabled, timeout: 15000,
}, async t => {
    const { api, id, settings } = await open(t);
    const missing = [0, 1].map(index => path.join(root, "tests", `missing-registration-${randomUUID()}-${index}`));
    const registered = valueOf(valueOf(await api.call("register_session", id, 1n, {
        sessions: missing.map((path, index) => ({ ...session(index, settings), workspace_path: path,
            sandbox_config: { read_only: [], read_write: [path], network: "none" } })),
        workspaces: missing.map(path => ({ path, filesystem_access: "read_write", network_access: "none", registry_mode: "reconcile" })),
    })));
    assert.equal(registered.state, "registering");
    const failures = [];
    for (const index of [0n, 1n]) {
        const error = errorOf(valueOf(await api.call("declare_request", id, 2n + index, index)));
        failures.push(error);
        const errors = [];
        const visit = error => {
            errorOf({ value: null, error });
            errors.push(error);
            error.causes.forEach(visit);
        };
        visit(error);
        const missingPath = missing[Number(index)];
        assert.ok(errors.some(error => error.data.some(data => typeof data?.path === "string"
            && path.resolve(data.path).toLowerCase() === path.resolve(missingPath).toLowerCase())), JSON.stringify(error));
    }
    const registrationFailures = new Map();
    for (const index of [0n, 1n]) {
        const event = valueOf(valueOf(await api.call("receive", id, index)));
        assert.ok(event);
        assert.equal(event.kind, "session_registration_failed");
        registrationFailures.set(Number(event.session_id), event);
    }
    for (const index of [0, 1]) {
        const event = registrationFailures.get(index);
        assert.deepEqual(event.data.error, failures[index]);
        assert.ok(event.references.some(reference => reference.type === "session_id" && reference.value === String(index)));
    }
    valueOf(valueOf(await api.call("close", id, 4n)));
});

test("two native sessions stream independently through one runtime and keep their command selectors", {
    skip: !enabled, timeout: 20000,
}, async t => {
    const bodies = [];
    const providerFailures = [];
    const server = createServer(async (request, response) => {
        try {
            let raw = "";
            for await (const chunk of request) raw += chunk;
            const body = JSON.parse(raw);
            bodies.push(body);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: "fixture response" } }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\ndata: [DONE]\n\n');
        } catch (error) {
            providerFailures.push(normalizeError(error, "test_provider_response", "system_error", [{ api: "ServerResponse" }]));
            response.destroy(error instanceof Error ? error : undefined);
        }
    });
    t.after(async () => {
        try {
            server.closeAllConnections();
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        } catch (error) {
            throw normalizeError(error, "test_provider_close", "system_error", [{ api: "Server.close" }]);
        }
    });
    try {
        const listening = once(server, "listening");
        server.listen(0, "127.0.0.1");
        await listening;
    } catch (error) {
        throw normalizeError(error, "test_provider_listen", "system_error", [{ api: "Server.listen" }]);
    }
    const { api, id, settings } = await open(t);
    const signature = `hh-test/batch-stream/${randomUUID()}`;
    valueOf(valueOf(await api.call("set_credential", settings, signature, "fixture-api-key")));
    t.after(() => {
        try {
            const erased = spawnSync(path.join(root, "executable/credential.exe"), [], {
                input: JSON.stringify({ operation: "erase", signature }), encoding: "utf8", windowsHide: true,
            });
            if (erased.error) throw erased.error;
            assert.equal(erased.status, 0, erased.stderr);
            valueOf(JSON.parse(erased.stdout));
        } catch (error) {
            throw normalizeError(error, "test_credential_cleanup", "system_error", [{ api: "spawnSync", signature }]);
        }
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const sessions = [0, 1].map(index => ({ ...session(index, settings), credential_signature: signature,
        endpoint: `http://127.0.0.1:${address.port}/` }));
    valueOf(valueOf(await api.call("register_session", id, 1n, { sessions, workspaces: [] })));
    let commandId = 2n;
    for (const index of [0n, 1n]) {
        valueOf(valueOf(await api.call("declare_request", id, commandId++, index)));
        const started = valueOf(valueOf(await api.call("start_request", id, commandId++, index)));
        assert.equal(BigInt(started.session_id), index);
        assert.equal(started.state, "streaming");
    }
    const providerSessions = new Set();
    await Promise.all([0n, 1n].map(async index => {
        for (;;) {
            const event = valueOf(valueOf(await api.call("receive", id, index)));
            assert.ok(event, `Session ${index} reached EOF before request_finished`);
            assert.equal(BigInt(event.session_id), index);
            if (event.source === "provider") providerSessions.add(String(index));
            if (event.source === "sessions" && event.type === "request_failed") assert.fail(JSON.stringify(event.data));
            if (event.source === "sessions" && event.type === "request_finished") return;
        }
    }));
    assert.deepEqual([...providerSessions].sort(), ["0", "1"]);
    assert.deepEqual(providerFailures, []);
    assert.deepEqual(bodies.map(body => body.messages[0].content).sort(), ["session 0", "session 1"]);
    for (const index of [0n, 1n]) {
        const status = valueOf(valueOf(await api.call("request_status", id, commandId++, index)));
        assert.equal(BigInt(status.session_id), index);
        assert.equal(status.result.model_finished, true);
        assert.equal(status.result.tools_seen, 0);
        const completed = valueOf(valueOf(await api.call("complete_request", id, commandId++, index, status.result.turn_id)));
        assert.equal(BigInt(completed.session_id), index);
        assert.equal(completed.state, "finished");
    }
    const closed = valueOf(valueOf(await api.call("close", id, commandId++)));
    assert.deepEqual(closed.result.sessions.map(result => BigInt(result.session_id)), [0n, 1n]);
});
