import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PluginRegistry } from "@hh/plugin-loader";
import { normalizeError } from "../dist/error.js";
import { errorOf, valueOf } from "./support.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const runtime = path.join(root, "build/package/sessions/Release/session_runtime.exe");
const runtimeSettings = path.join(root, "configs/runtime.toml");
const protocolRegistry = path.join(root, "configs/model_protocol.json");
const enabled = process.env.HH_SESSION_RUNTIME_INTEGRATION === "1"
    && process.platform === "win32" && existsSync(runtime);

const config = {
    model: {
        id: "fixture-model", url: "http://127.0.0.1/v1/chat/completions",
        credential_signature: "hh-test/sandbox-modes",
    },
    protocol: { registry_path: protocolRegistry },
    conversation: { history: [], current: { messages: [{ role: "user", content: "fixture" }] }, compaction_prompt: "" },
    tools: { definitions: [], result_timeout_ms: 1000 },
    context: { limit_tokens: 64000, compact_threshold_tokens: 63000 },
    runtime: {
        session_timeout_ms: -1, workspace_path: root, settings_path: runtimeSettings,
        filesystem_access: "none", network_access: "none", workspace_registry_mode: "reconcile",
    },
};

async function open(t) {
    const api = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const id = valueOf(valueOf(await api.call("open_runtime", runtimeSettings))).runtime_id;
    t.after(async () => { valueOf(valueOf(await api.call("close_runtime", id))); });
    const ready = valueOf(valueOf(await api.call("receive", id)));
    assert.equal(ready.protocol_version, 3);
    return { api, id };
}

function errorTree(error) {
    errorOf({ value: null, error });
    return [error, ...error.causes.flatMap(errorTree)];
}

for (const mode of ["refresh", "reconcile"]) {
    test(`native runtime accepts ${mode} SessionConfig without requesting a provider`, { skip: !enabled, timeout: 15000 }, async t => {
        const { api, id } = await open(t);
        const result = valueOf(valueOf(await api.call("register_session", id, 1n, {
            ...config, runtime: { ...config.runtime, workspace_registry_mode: mode },
        }, true)));
        assert.equal(result.state, "request");
        assert.equal(valueOf(valueOf(await api.call("close", id, 2n))).state, "closed");
    });
}

test("workspace_access_ready reaches the plugin before register_session finishes", { skip: !enabled, timeout: 15000 }, async t => {
    const { api, id } = await open(t);
    const workspace = fileURLToPath(new URL(`./fixtures/native-access-${randomUUID()}/`, import.meta.url));
    t.after(async () => {
        try { await rm(workspace, { recursive: true, force: true }); }
        catch (error) { throw normalizeError(error, "test_workspace_cleanup", "system_error", [{ path: workspace }]); }
    });
    await mkdir(workspace, { recursive: true });

    const registering = api.call("register_session", id, 1n, {
        ...config,
        runtime: { ...config.runtime, workspace_path: workspace,
            filesystem_access: "read_write", workspace_registry_mode: "reconcile" },
    }, true);

    const accessReady = valueOf(valueOf(await api.call("receive", id)));
    assert.equal(accessReady.kind, "workspace_access_ready");
    assert.equal(accessReady.workspace_path, workspace);
    assert.equal(accessReady.filesystem_access, "read_write");
    assert.equal(accessReady.apply, true);
    assert.equal(accessReady.registry_mode, "reconcile");

    const registered = valueOf(valueOf(await registering));
    assert.equal(registered.state, "request");
    assert.equal(valueOf(valueOf(await api.call("close", id, 2n))).state, "closed");
});

test("native IPC rejects old boolean and unsupported workspace modes and preserves the original error through streams", { skip: !enabled, timeout: 15000 }, async t => {
    const { api, id } = await open(t);
    let commandId = 1n;
    for (const mode of [true, false, "reuse", "false", "", null, 1, {}]) {
        const sentId = commandId++;
        // Raw send intentionally bypasses manifest/builder validation to exercise the native wire boundary.
        valueOf(valueOf(await api.call("send", id, [sentId, 1, {
            ...config, runtime: { ...config.runtime, workspace_registry_mode: mode, apply: true },
        }])));
        const event = valueOf(valueOf(await api.call("receive", id)));
        assert.equal(event.kind, "command_failed");
        assert.equal(BigInt(event.command_id), sentId);
        const original = valueOf(valueOf(await api.call("stream_error", id)));
        assert.equal(event.data.error, original);
        assert.ok(errorTree(original).every(error => typeof error.message === "string" && typeof error.type === "string"));
        assert.deepEqual(JSON.parse(JSON.stringify(original)), original);
    }
});

test("native runtime TOML rejects old boolean and unsupported modes with the original path", { skip: !enabled, timeout: 15000 }, async t => {
    const { api, id } = await open(t);
    let commandId = 1n;
    for (const entry of ["true", "false", '"reuse"', '""']) {
        const settings = fileURLToPath(new URL(`./fixtures/native-mode-settings-${randomUUID()}.toml`, import.meta.url));
        t.after(async () => {
            try { await rm(settings, { force: true }); }
            catch (error) { throw normalizeError(error, "test_settings_cleanup", "system_error", [{ path: settings }]); }
        });
        try { await writeFile(settings, `[runtime]\nregistry_mode = ${entry}\n`, "utf8"); }
        catch (error) { throw normalizeError(error, "test_settings_write", "system_error", [{ path: settings }]); }
        const failed = valueOf(await api.call("register_session", id, commandId++, {
            ...config, runtime: { ...config.runtime, settings_path: settings },
        }, true));
        const original = errorOf(failed);
        assert.ok(errorTree(original).some(error => error.operation === "load_runtime_requirements"
            && error.data.some(data => data?.field === "runtime.registry_mode" && data.path === settings)));
        assert.equal(valueOf(valueOf(await api.call("stream_error", id))), original);
        assert.equal(valueOf(await api.call("get_error"))[0], original);
    }
});
