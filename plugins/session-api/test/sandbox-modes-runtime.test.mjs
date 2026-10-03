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
const enabled = process.env.HH_SESSION_RUNTIME_INTEGRATION === "1"
    && process.platform === "win32" && existsSync(runtime);

const config = {
    credential_signature: "hh-test/sandbox-modes", history: [],
    session_current: { messages: [{ role: "user", content: "fixture" }] }, tool_definitions: [],
    provider: "openai", endpoint: "http://127.0.0.1/", model_id: "fixture-model",
    context_limit: 64000, compact_threshold: 63000, tool_result_timeout_ms: 1000, session_timeout_ms: -1,
    compaction_prompt: "", workspace_path: root, settings_path: runtimeSettings,
    sandbox_config: { read_only: [], read_write: [], network: "none" },
};

async function open(t) {
    const api = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const id = valueOf(valueOf(await api.call("open_runtime", runtimeSettings))).runtime_id;
    t.after(async () => { valueOf(valueOf(await api.call("close_runtime", id))); });
    return { api, id };
}

function errorTree(error) {
    errorOf({ value: null, error });
    return [error, ...error.causes.flatMap(errorTree)];
}

for (const mode of ["refresh", "reconcile"]) {
    test(`native runtime accepts explicit ${mode} workspace registration without requesting a provider`, { skip: !enabled, timeout: 15000 }, async t => {
        const { api, id } = await open(t);
        const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
        const workspace = path.join(fixtures, `native-workspace-${randomUUID()}`);
        try { await mkdir(workspace); }
        catch (error) { throw normalizeError(error, "test_workspace_create", "system_error", [{ path: workspace }]); }
        t.after(async () => {
            assert.ok(path.resolve(workspace).startsWith(path.resolve(fixtures) + path.sep));
            try { await rm(workspace, { recursive: true, force: true }); }
            catch (error) { throw normalizeError(error, "test_workspace_cleanup", "system_error", [{ path: workspace }]); }
        });
        const result = valueOf(valueOf(await api.call("register_session", id, 1n, {
            sessions: [{ ...config, workspace_path: workspace,
                sandbox_config: { read_only: [], read_write: [workspace], network: "none" } }],
            workspaces: [{ path: workspace, filesystem_access: "read_write", network_access: "none", registry_mode: mode }],
        })));
        assert.equal(result.state, "registering");
        assert.equal(result.result.sessions[0].state, "registering");
        assert.equal(valueOf(valueOf(await api.call("declare_request", id, 2n, 0n))).state, "request");
        assert.equal(valueOf(valueOf(await api.call("close", id, 3n))).state, "closed");
    });
}

test("session-api rejects old boolean and unsupported workspace modes before native registration", { skip: !enabled, timeout: 15000 }, async t => {
    const { api, id } = await open(t);
    let commandId = 1n;
    for (const mode of [true, false, "reuse", "false", "", null, 1, {}]) {
        const original = errorOf(await api.call("register_session", id, commandId++, {
            sessions: [config],
            workspaces: [{ path: root, filesystem_access: "read_write", network_access: "none", registry_mode: mode }],
        }));
        assert.equal(original.type, "validation_error");
        assert.ok(errorTree(original).every(error => typeof error.message === "string" && typeof error.type === "string"));
        assert.deepEqual(JSON.parse(JSON.stringify(original)), original);
    }
});

test("native runtime TOML rejects old boolean and unsupported modes with the original path", { skip: !enabled, timeout: 15000 }, async t => {
    for (const entry of ["true", "false", '"reuse"', '""']) {
        const { api, id } = await open(t);
        let commandId = 1n;
        const settings = fileURLToPath(new URL(`./fixtures/native-mode-settings-${randomUUID()}.toml`, import.meta.url));
        t.after(async () => {
            try { await rm(settings, { force: true }); }
            catch (error) { throw normalizeError(error, "test_settings_cleanup", "system_error", [{ path: settings }]); }
        });
        try { await writeFile(settings, `[runtime]\nregistry_mode = ${entry}\n`, "utf8"); }
        catch (error) { throw normalizeError(error, "test_settings_write", "system_error", [{ path: settings }]); }
        const registered = valueOf(valueOf(await api.call("register_session", id, commandId++, {
            sessions: [{ ...config, settings_path: settings }], workspaces: [],
        })));
        assert.equal(registered.state, "registering");
        const failed = valueOf(await api.call("declare_request", id, commandId++, 0n));
        const original = errorOf(failed);
        assert.ok(errorTree(original).some(error => error.operation === "load_runtime_requirements"
            && error.data.some(data => data?.field === "runtime.registry_mode" && data.path === settings)));
        assert.deepEqual(valueOf(valueOf(await api.call("stream_error", id, 0n))), original);
        assert.equal(valueOf(await api.call("get_error"))[0], original);
        valueOf(valueOf(await api.call("close", id, commandId++)));
    }
});
