import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PluginRegistry } from "@hh/plugin-loader";
import { plugin } from "../dist/index.js";
import { errorOf, hhError, valueOf, wire } from "./support.mjs";

test("session-api exposes cancellation without adding a second plugin", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    assert.equal(loaded.apis.length, 24);
    const cancel = loaded.manifest.apis.find(api => api.name === "cancel_session");
    assert.equal(cancel.id, 29);
    assert.deepEqual(cancel.input.required, ["runtime_id", "command_id"]);
    assert.deepEqual(cancel.output.oneOf[0].properties.value.required, ["command_id", "submitted"]);
    const parsed = valueOf(await loaded.call("parse_event", wire()));
    assert.equal(valueOf(parsed).kind, "ready");
});

test("cancel sends only a request and validates runtime/command ids", async () => {
    const malformed = errorOf(await plugin.invoke({ api: 29, input: { runtime_id: 9n, command_id: 0n } }));
    assert.equal(malformed.operation, "cancel_session");
    assert.equal(malformed.type, "validation_error");
    const missing = errorOf(await plugin.invoke({ api: 29, input: { runtime_id: 999n, command_id: 1n } }));
    assert.equal(missing.type, "state_error");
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

const sessionConfig = {
    model: { id: "fixture-model", url: "https://api.openai.com/v1/responses", credential_signature: "fixture-signature" },
    protocol: { registry_path: "protocol.json" },
    conversation: { history: [], current: { messages: [{ role: "user", content: "fixture" }] }, compaction_prompt: "" },
    tools: { definitions: [], result_timeout_ms: 1000 },
    context: { limit_tokens: 100, compact_threshold_tokens: 60 },
    runtime: {
        session_timeout_ms: -1, workspace_path: process.cwd(), settings_path: "runtime.toml",
        filesystem_access: "none", network_access: "none", workspace_registry_mode: "reconcile",
    },
};

test("manifest accepts both registry modes and rejects old booleans before invoking the plugin", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    valueOf(await loaded.call("get_error"));
    const register = loaded.manifest.apis.find(api => api.name === "register_session").input;
    const schema = register.$defs.session_config.properties.runtime.properties.workspace_registry_mode;
    assert.equal(schema.type, "string");
    assert.deepEqual(schema.enum, ["refresh", "reconcile"]);
    assert.deepEqual(register.properties.apply, { type: "boolean" });
    for (const mode of ["refresh", "reconcile"]) {
        const result = valueOf(await loaded.call("register_session", 999n, 1n, {
            ...sessionConfig, runtime: { ...sessionConfig.runtime, workspace_registry_mode: mode },
        }, true));
        assert.equal(errorOf(result).type, "state_error");
    }
    valueOf(await loaded.call("get_error"));
    for (const mode of [true, false, "reuse", "true", "false", "", "REFRESH", null, 1, {}]) {
        const error = errorOf(await loaded.call("register_session", 999n, 1n, {
            ...sessionConfig, runtime: { ...sessionConfig.runtime, workspace_registry_mode: mode },
        }, true));
        assert.equal(error.source, "plugin_loader");
        assert.equal(error.operation, "input_validate");
        assert.equal(error.type, "validation_error");
        assert.ok(error.data[0].schema_errors.some(item => item.instancePath === "/config/runtime/workspace_registry_mode"));
        assert.deepEqual(error.causes, []);
    }
    assert.deepEqual(valueOf(await loaded.call("get_error")), []);
});

test("direct plugin registration rejects legacy modes and queues the identical HHError", async () => {
    await plugin.invoke({ api: 15 });
    for (const mode of [true, false, "reuse", "false"]) {
        const error = errorOf(await plugin.invoke({ api: 1, input: {
            runtime_id: 999n, command_id: 1n,
            config: { ...sessionConfig, runtime: { ...sessionConfig.runtime, workspace_registry_mode: mode } },
            apply: true,
        } }));
        assert.equal(error.operation, "register_session");
        assert.equal(error.type, "validation_error");
        assert.equal(error.data[0].field, "runtime");
        assert.equal(error.data[0].value.workspace_registry_mode, mode);
        assert.equal((await plugin.invoke({ api: 15 }))[0], error);
    }
});
