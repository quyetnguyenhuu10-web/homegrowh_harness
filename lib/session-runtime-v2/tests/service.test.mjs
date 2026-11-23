import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { sessionRuntime, sessionModel } from "../dist/index.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");

test("public library entrypoint exposes direct model/runtime capabilities", async () => {
    for (const name of ["openRuntime", "openPersistentRuntime", "registerSession",
        "cancelSession", "releasePersistentRuntime", "closeRuntime", "parseEvent",
        "streamRuntimeEvent", "executeRuntimeCommand"]) {
        assert.equal(typeof sessionRuntime[name], "function", name);
    }
    for (const name of ["getActiveModel", "listModels", "setActiveModel",
        "mapStaticConfig", "buildSessionConfig", "sessionCurrentFromText", "setCredential"]) {
        assert.equal(typeof sessionModel[name], "function", name);
    }
    assert.equal(typeof sessionRuntime.invoke, "function");
    assert.equal(typeof sessionModel.invoke, "function");
    const unsupported = await sessionRuntime.invoke("list_models", {});
    assert.equal(unsupported.error.type, "validation_error");
    const models = await sessionModel.invoke("list_models", { runtime_config_path: runtimePath });
    assert.equal(models.error, null, JSON.stringify(models.error));
    assert.ok(Array.isArray(models.value));
});

test("direct model configuration preserves native runtime fields, owner and errors", async () => {
    const active = await sessionModel.getActiveModel(runtimePath);
    assert.equal(active.error, null, JSON.stringify(active.error));
    const base = { workspace_path: root, runtime_config_path: runtimePath, model_id: active.value.model_id };
    const mapped = await sessionModel.mapStaticConfig(base);
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    const mappedByName = await sessionRuntime.invoke("map_static_config", base);
    assert.deepEqual(mappedByName, mapped);
    assert.deepEqual(mapped.value.runtime, {
        runtime_path: runtimePath, session_timeout_ms: -1,
    });
    const built = await sessionModel.buildSessionConfig({ ...base,
        history: [], session_current: { messages: [{ role: "user", content: "fixture" }] },
        conversation_db_path: resolve(root, "build/library-contract-fixture"),
    });
    assert.equal(built.error, null, JSON.stringify(built.error));
    assert.equal(Object.hasOwn(built.value.conversation, "terminal_owner_id"), false,
        "Only the trusted composition root supplies the real Terminal owner");
    assert.deepEqual(built.value.runtime, mapped.value.runtime);

    const bad = await sessionModel.mapStaticConfig({ ...base, model_id: "missing-library-model" });
    assert.equal(bad.value, null);
    assert.equal(bad.error.operation, "map_static_config");
    assert.deepEqual(Object.keys(bad.error).sort(),
        ["source", "operation", "type", "message", "data", "causes"].sort());
});

test("register_session retains native tool schemas and validates the private execution route", async () => {
    const active = await sessionModel.getActiveModel(runtimePath);
    assert.equal(active.error, null, JSON.stringify(active.error));
    const built = await sessionModel.buildSessionConfig({
        workspace_path: root, runtime_config_path: runtimePath,
        model_id: active.value.model_id, history: [],
        session_current: { messages: [{ role: "user", content: "contract" }] },
    });
    assert.equal(built.error, null, JSON.stringify(built.error));
    const { tools: _schemas, ...withoutTools } = built.value;
    const route = { endpoint: "\\\\.\\pipe\\hh-session-tool-test", address: "tool.execution" };
    const nativeConfig = { ...built.value, runtime: { ...built.value.runtime, tool_executor: route } };
    const absentRuntime = 9223372036854775807n;
    const accepted = await sessionRuntime.invoke("register_session", {
        runtime_id: absentRuntime, command_id: 1n, config: nativeConfig,
    });
    assert.equal(accepted.error?.type, "state_error", JSON.stringify(accepted.error));
    assert.notEqual(accepted.error?.operation, "register_session");

    for (const invalidConfig of [
        withoutTools,
        { ...nativeConfig, runtime: { ...nativeConfig.runtime, tool_executor: { endpoint: route.endpoint } } },
    ]) {
        const rejected = await sessionRuntime.invoke("register_session", {
            runtime_id: absentRuntime, command_id: 1n, config: invalidConfig,
        });
        assert.equal(rejected.error?.type, "validation_error");
    }
});

test("direct runtime preserves uint64 events and rejects unowned IDs", async () => {
    const event = sessionRuntime.parseEvent([
        9007199254740993n, 9007199254740994n, "sessions_v2", 2,
        "request_start", [], {},
    ]);
    assert.equal(event.error, null, JSON.stringify(event.error));
    assert.equal(event.value.sequence, 9007199254740993n);
    assert.equal(event.value.timestamp_ms, 9007199254740994n);
    const named = await sessionRuntime.invoke("parse_event", { raw: [
        9007199254740993n, 9007199254740994n, "sessions_v2", 2,
        "request_start", [], {},
    ] });
    assert.deepEqual(named, event);
    const invalidId = 9223372036854775807n;
    for (const result of [
        await sessionRuntime.streamRuntimeEvent(invalidId),
        sessionRuntime.releasePersistentRuntime(invalidId),
        await sessionRuntime.closeRuntime(invalidId),
    ]) {
        assert.equal(result.value, null);
        assert.equal(result.error.type, "state_error");
    }
});

test("named public facade validates untrusted request fields before native execution", async () => {
    const malformed = [
        [sessionRuntime, "register_session", { runtime_id: "invalid", command_id: 1n, config: {} }],
        [sessionRuntime, "register_session", { runtime_id: 1n, command_id: 1n, config: {
            model: {}, protocol: {}, conversation: {}, tools: {}, context: {}, runtime: {},
        } }],
        [sessionRuntime, "approve_tool", { runtime_id: 1n, command_id: 2n, turn_id: "not-uint64", tool_index: 0n }],
        [sessionRuntime, "open_persistent_runtime", { settings_path: runtimePath, terminal_owner_id: 19 }],
        [sessionRuntime, "set_credential", { settings_path: runtimePath, credential_signature: "fixture" }],
        [sessionRuntime, "build_session_config", { workspace_path: root, runtime_config_path: runtimePath,
            model_id: "fixture", history: "invalid", session_current: {} }],
        [sessionModel, "list_models", { runtime_config_path: null }],
        [sessionModel, "set_active_model", {
            runtime_config_path: runtimePath, model_id: "fixture", reasoning_effort: [],
        }],
    ];
    for (const [facade, name, input] of malformed) {
        const result = await facade.invoke(name, input);
        assert.equal(result.value, null, name);
        assert.equal(result.error.type, "validation_error", name);
        assert.deepEqual(Object.keys(result.error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort(), name);
    }
});

test("library source has no plugin loader or Chat Workspace dependency", async () => {
    async function scan(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const file = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
            if (entry.isDirectory()) await scan(file);
            else if (entry.name.endsWith(".ts")) {
                const content = await readFile(file, "utf8");
                assert.doesNotMatch(content, /from ["']@hh\/plugin["']|chat-workspace|private\/session-api/);
            }
        }
    }
    await scan(new URL("../src/", import.meta.url));
    const config = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(config.dependencies["@hh/plugin"], undefined);
});
