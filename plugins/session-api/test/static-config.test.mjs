import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { PluginRegistry } from "@hh/plugin-loader";
import { registerSession } from "../dist/commands.js";
import { buildSessionConfig, getActiveModel, listModels, mapStaticConfig, setActiveModel } from "../dist/static_config.js";
import { normalizeError } from "../dist/error.js";
import { errorOf, valueOf } from "./support.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

async function fixture(t, access = "read_only", mode = "reconcile") {
    const directory = path.join(fixtures, `static-config-${randomUUID()}`);
    const workspace = path.join(directory, "workspace");
    const runtime = path.join(directory, "runtime.toml");
    const conversation = path.join(directory, "conversation.toml");
    t.after(async () => {
        assert.ok(path.resolve(directory).startsWith(path.resolve(fixtures) + path.sep));
        try { await rm(directory, { recursive: true, force: true }); }
        catch (error) {
            throw normalizeError(error, "test_static_config_cleanup", "system_error", [{ path: directory }]);
        }
    });
    try {
        await mkdir(directory);
        await mkdir(workspace);
        await writeFile(runtime,
            '[runtime]\nregistry_mode = "reconcile"\nconfig_directory = { path = "." }\n' +
            'tool_result_timeout_ms = 1200\nsession_timeout_ms = -1\n');
        await writeFile(path.join(directory, "settings.toml"),
            'active_model = "fixture-model"\n' +
            'tool_definitions_path = "tools.json"\n[[model]]\nprovider = "openai"\n' +
            'endpoint = "http://fixture.test"\nmodel_id = "fixture-model"\nname = "Fixture Model"\ncredential_id = "fixture-key"\n' +
            'context_limit = 100\ncompact_threshold = 60\ncompaction_prompt_path = "prompt.txt"\n' +
            '[[model]]\nprovider = "deepseek"\nendpoint = "http://second.test"\nmodel_id = "second-model"\n' +
            'name = "Second Model"\ncredential_id = "second-key"\ncontext_limit = 200\ncompact_threshold = 120\n' +
            'compaction_prompt_path = "prompt.txt"\n');
        await writeFile(conversation,
            '[conversation]\nactive_id = "fixture"\n[conversation.fixture]\n' +
            `sandbox = { registry_mode = "${mode}" }\naccess_defauls = "${access}"\n` +
            'internal_repo = []\nexternal_repo = []\n');
        await writeFile(path.join(directory, "tools.json"), "[]");
        await writeFile(path.join(directory, "prompt.txt"), "fixture compaction prompt");
    } catch (error) {
        throw normalizeError(error, "test_static_config_write", "system_error", [{ path: directory }]);
    }
    return { directory, workspace, runtime, conversation };
}

test("model helper lists configured models and static mapper accepts an explicit model", async t => {
    const f = await fixture(t);
    const models = valueOf(await listModels(f.runtime));
    assert.deepEqual(models.map(model => [model.model_id, model.name]), [
        ["fixture-model", "Fixture Model"],
        ["second-model", "Second Model"],
    ]);
    const active = valueOf(await getActiveModel(f.runtime));
    assert.equal(active.model_id, "fixture-model");
    assert.equal(active.provider, "openai");

    const mapped = valueOf(await mapStaticConfig({
        workspace_path: f.workspace,
        runtime_config_path: f.runtime,
        model_id: "second-model",
    }));
    assert.equal(mapped.model_id, "second-model");
    assert.equal(mapped.provider, "deepseek");
    assert.equal(mapped.endpoint, "http://second.test");
    assert.equal(mapped.credential_signature, "second-key");
    assert.equal(mapped.context_limit, 200);
});

test("active model helper rereads settings after the active model changes", async t => {
    const f = await fixture(t);
    assert.equal(valueOf(await getActiveModel(f.runtime)).model_id, "fixture-model");
    valueOf(await setActiveModel(f.runtime, "second-model"));
    const reread = valueOf(await getActiveModel(f.runtime));
    assert.equal(reread.model_id, "second-model");
    assert.equal(reread.provider, "deepseek");
});

test("session config helper composes static config with explicit history and current message", async t => {
    const f = await fixture(t);
    const history = [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }];
    const sessionCurrent = { messages: [{ role: "user", content: "current" }] };
    const config = valueOf(await buildSessionConfig({
        workspace_path: f.workspace,
        runtime_config_path: f.runtime,
        model_id: "second-model",
        history,
        session_current: sessionCurrent,
    }));
    assert.equal(config.model_id, "second-model");
    assert.equal(config.provider, "deepseek");
    assert.deepEqual(config.history, history);
    assert.deepEqual(config.session_current, sessionCurrent);
});

for (const [access, filesystemAccess, network] of [
    ["read_only", "read_only", "none"],
    ["approval_required", "read_write", "none"],
    ["full_access", "read_write", "internet_client"],
]) {
    test(`static mapper resolves ${access} into the single SessionConfig policy`, async t => {
        const f = await fixture(t, access, "refresh");
        const api = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
        const mapped = valueOf(valueOf(await api.call("map_static_config", f.workspace, f.runtime, "fixture-model")));

        assert.equal(mapped.filesystem_access, filesystemAccess);
        assert.equal(mapped.network_access, network);
        assert.equal(mapped.workspace_registry_mode, "refresh");
        assert.equal(mapped.workspace_path, f.workspace);
        assert.equal(mapped.settings_path, path.resolve(f.runtime));
        assert.equal(mapped.compaction_prompt, "fixture compaction prompt");
        assert.deepEqual(mapped.tool_definitions, []);

        assert.equal(mapped.workspace_registration, undefined);
        assert.equal(mapped.sandbox_config, undefined);
        assert.equal(mapped.apply, undefined);
        assert.equal(mapped.history, undefined);
        assert.equal(mapped.session_current, undefined);

        const command = valueOf(registerSession(1, {
            ...mapped,
            history: [],
            session_current: { messages: [] },
        }, true));
        assert.equal(command[0], 1n);
        assert.equal(command[1], 1);
        assert.equal(command[2].apply, true);
        assert.equal(command[2].filesystem_access, filesystemAccess);
        assert.equal(command[2].network_access, network);
    });
}

test("static mapper uses an explicit repo policy over the conversation default", async t => {
    const f = await fixture(t, "full_access");
    const source = '[conversation]\nactive_id = "fixture"\n[conversation.fixture]\n' +
        'sandbox = { registry_mode = "reconcile" }\naccess_defauls = "full_access"\n' +
        `internal_repo = [{ path = ${JSON.stringify(f.workspace.replaceAll("\\", "/"))}, access = "read_only" }]\n` +
        'external_repo = []\n';
    try { await writeFile(f.conversation, source); }
    catch (error) {
        throw normalizeError(error, "test_static_config_write", "system_error", [{ path: f.conversation }]);
    }

    const mapped = valueOf(await mapStaticConfig({
        workspace_path: f.workspace,
        runtime_config_path: f.runtime,
        model_id: "fixture-model",
    }));
    assert.equal(mapped.filesystem_access, "read_only");
    assert.equal(mapped.network_access, "none");
    assert.equal(mapped.workspace_registry_mode, "reconcile");
    try { assert.equal(await readFile(f.conversation, "utf8"), source); }
    catch (error) {
        throw normalizeError(error, "test_static_config_read", "system_error", [{ path: f.conversation }]);
    }
});

test("static mapper preserves native read errors and the requested paths", async t => {
    const f = await fixture(t);
    const missing = path.join(f.directory, "missing-runtime.toml");
    const error = errorOf(await mapStaticConfig({
        workspace_path: f.workspace,
        runtime_config_path: missing,
        model_id: "fixture-model",
    }));
    assert.equal(error.operation, "map_static_config");
    assert.equal(error.type, "configuration_error");
    assert.ok(error.data.some(data => data?.code === "ENOENT"
        && data.path === missing
        && typeof data.errno === "number"));
    assert.ok(error.data.some(data => data?.runtime_config_path === path.resolve(missing)
        && data.workspace_path === f.workspace));
});

test("static mapper requires an explicit model id", async t => {
    const f = await fixture(t);
    const error = errorOf(await mapStaticConfig({
        workspace_path: f.workspace,
        runtime_config_path: f.runtime,
        model_id: "",
    }));
    assert.equal(error.operation, "map_static_config");
    assert.equal(error.type, "validation_error");
});
