import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PluginRegistry } from "@hh/plugin-loader";
import { plugin } from "../dist/index.js";
import { errorOf, hhError, valueOf, wire } from "./support.mjs";

test("all 17 plugin API schemas load through the existing plugin loader", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    assert.equal(loaded.apis.length, 17);
    const parsed = valueOf(await loaded.call("parse_event", wire()));
    assert.equal(valueOf(parsed).kind, "ready");
});

test("plugin forwards parse errors through Result and drains the same HHError objects", async () => {
    await plugin.invoke({ api: 15, input: {} });
    const failed = await plugin.invoke({ api: 13, input: { raw: ["malformed"] } });
    const error = errorOf(failed);
    assert.equal(error.source, "session_api");
    assert.equal(error.operation, "parse_event");
    const errors = await plugin.invoke({ api: 15, input: {} });
    assert.equal(errors.length, 1);
    assert.equal(errors[0], error);
    assert.deepEqual(await plugin.invoke({ api: 15, input: {} }), []);
});

test("unsupported API and malformed invocation input always produce queued HHError", async () => {
    await plugin.invoke({ api: 15 });
    for (const request of [
        { api: 999, input: {} }, { api: 9, input: null }, { api: 42, input: {} }, null,
    ]) {
        const error = errorOf(await plugin.invoke(request));
        assert.equal(error.source, "session_api");
        assert.equal(error.type, "validation_error");
    }
    const errors = await plugin.invoke({ api: 15 });
    assert.equal(errors.length, 4);
    for (const error of errors) errorOf({ value: null, error });
});

test("parsed events retain provider and secondary payloads in data.error", async () => {
    const original = hhError();
    for (const [source, type] of [["provider", "http_error"], ["sessions", "secondary_error"]]) {
        const parsed = valueOf(await plugin.invoke({ api: 13, input: { raw: wire(type, { error: original }, source, 4) } }));
        assert.equal(parsed.data.error, original);
        assert.equal(parsed.error, undefined);
        assert.equal(parsed.code, undefined);
        assert.equal(parsed.body, undefined);
    }
});

test("manifest outputs use one canonical HHError schema and preserve the required get_error contract", async () => {
    const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
    const canonical = manifest.apis[0].output.$defs.hh_error;
    assert.deepEqual(canonical.required, ["source", "operation", "type", "message", "data", "causes"]);
    assert.equal(canonical.properties.data.type, "array");
    assert.equal(canonical.properties.causes.type, "array");
    for (const api of manifest.apis) assert.deepEqual(api.output.$defs.hh_error, canonical);
    const getError = manifest.apis.find(api => api.id === 15);
    assert.equal(getError.output.type, "array");
    assert.equal(getError.output.items, true);
    assert.deepEqual(getError.output.allOf[0].items, { $ref: "#/$defs/hh_error" });
});

test("workspace registration failures pass the parsed-event output schema with the original Error", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const original = hhError("unrelated workspace failure", "sandbox");
    const data = { path: "unrelated", filesystem_access: "read_only", error: original };
    const event = valueOf(valueOf(await loaded.call("parse_event", wire("workspace_registration_failed", data, "session_runtime", 4))));
    assert.equal(event.kind, "workspace_registration_failed");
    assert.equal(event.session_id, undefined);
    assert.equal(event.data, data);
    assert.equal(event.data.error, original);
});

const sessionConfig = {
    credential_signature: "fixture-signature", history: [], session_current: { messages: [{ role: "user", content: "fixture" }] }, tool_definitions: [],
    provider: "openai", endpoint: "https://example.test", model_id: "fixture-model",
    context_limit: 100, compact_threshold: 60, tool_result_timeout_ms: 1000, session_timeout_ms: -1,
    compaction_prompt: "", workspace_path: process.cwd(), settings_path: "runtime.toml",
    sandbox_config: { read_only: [], read_write: [], network: "none" },
};

const runtimeConfig = { sessions: [sessionConfig], workspaces: [] };
const registration = mode => ({ ...runtimeConfig,
    workspaces: [{ path: process.cwd(), filesystem_access: "read_write", network_access: "none", registry_mode: mode }] });

test("manifest accepts both registry modes and rejects old booleans before invoking the plugin", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    valueOf(await loaded.call("get_error"));
    const schema = loaded.manifest.apis.find(api => api.name === "register_session").input.$defs.workspace_config.properties.registry_mode;
    assert.deepEqual(schema.enum, ["refresh", "reconcile"]);
    for (const mode of ["refresh", "reconcile"]) {
        const result = valueOf(await loaded.call("register_session", 999n, 1n, registration(mode)));
        assert.equal(errorOf(result).type, "state_error");
    }
    valueOf(await loaded.call("get_error"));
    for (const mode of [true, false, "reuse", "true", "false", "", "REFRESH", null, 1, {}]) {
        const error = errorOf(await loaded.call("register_session", 999n, 1n, registration(mode)));
        assert.equal(error.source, "plugin_loader");
        assert.equal(error.operation, "input_validate");
        assert.equal(error.type, "validation_error");
        assert.ok(error.data[0].schema_errors.some(item => item.instancePath === "/config/workspaces/0/registry_mode"));
        assert.deepEqual(error.causes, []);
    }
    assert.deepEqual(valueOf(await loaded.call("get_error")), []);
});

test("direct plugin registration rejects legacy modes and queues the identical HHError", async () => {
    await plugin.invoke({ api: 15 });
    for (const mode of [true, false, "reuse", "false"]) {
        const error = errorOf(await plugin.invoke({ api: 1, input: {
            runtime_id: 999n, command_id: 1n, config: registration(mode),
        } }));
        assert.equal(error.operation, "register_session");
        assert.equal(error.type, "validation_error");
        assert.deepEqual(error.data, [{ field: "workspaces[0].registry_mode", value: mode }]);
        assert.equal((await plugin.invoke({ api: 15 }))[0], error);
    }
});

test("manifest accepts batch configs and empty registrations, and rejects single-session or legacy shapes", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    for (const sessions of [[sessionConfig], [sessionConfig, { ...sessionConfig, workspace_path: "second-workspace" }]]) {
        assert.equal(errorOf(valueOf(await loaded.call("register_session", 999n, 1n, { sessions, workspaces: [] }))).type, "state_error");
    }
    for (const config of [sessionConfig, { sessions: [], workspaces: [] }, { sessions: [sessionConfig] },
        { sessions: [{ config: sessionConfig, requested_permissions: sessionConfig.sandbox_config }], workspaces: [] },
        ...["workspace_registry_mode", "refresh_workspace", "requested_permissions"].map(field => ({
            sessions: [{ ...sessionConfig, [field]: "refresh" }], workspaces: [],
        })),
        { ...runtimeConfig, workspaces: [{ path: ".", access: "read_write", registry_mode: "refresh" }] },
        { ...runtimeConfig, workspaces: [{ path: ".", filesystem_access: "read_write", registry_mode: "refresh" }] }]) {
        assert.equal(errorOf(await loaded.call("register_session", 999n, 1n, config)).operation, "input_validate");
    }
});

test("selected APIs require a session_id and accept zero as a session selector", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    for (const [name, extra] of [["declare_request", []], ["start_request", []], ["request_status", []],
        ["approve_tool", [1n, 0n]], ["complete_request", [1n]]]) {
        assert.equal(errorOf(valueOf(await loaded.call(name, 999n, 1n, 0n, ...extra))).type, "state_error");
        const api = loaded.apis.find(api => api.name === name);
        assert.equal(errorOf(await api.invoke({ runtime_id: 999n, command_id: 1n })).operation, "input_validate");
    }
});
