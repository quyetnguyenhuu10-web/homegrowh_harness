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
            'tool_definitions_path = "tools.json"\n[[model]]\n' +
            'active_endpoint = "https://api.openai.com/v1/responses"\nmodel_id = "fixture-model"\nname = "Fixture Model"\ncredential_id = "fixture-key"\n' +
            'reasoning_effort = "medium"\nreasoning_efforts = ["low", "medium", "high"]\n' +
            'context_limit = 100\ncompact_threshold = 60\ncompaction_prompt_path = "prompt.txt"\n' +
            '[[model]]\nactive_endpoint = "https://api.deepseek.com/responses"\nmodel_id = "second-model"\n' +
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
    assert.deepEqual(active.reasoning_efforts, ["low", "medium", "high"]);
    assert.equal(active.reasoning_effort, "medium");
    assert.deepEqual(models[1].reasoning_efforts, []);

    const mapped = valueOf(await mapStaticConfig({
        workspace_path: f.workspace,
        runtime_config_path: f.runtime,
        model_id: "second-model",
    }));
    assert.equal(mapped.model.id, "second-model");
    assert.equal(mapped.model.url, "https://api.deepseek.com/responses");
    assert.equal(mapped.model.credential_signature, "second-key");
    assert.equal(mapped.context.limit_tokens, 200);
});

test("active model helper rereads settings after the active model changes", async t => {
    const f = await fixture(t);
    assert.equal(valueOf(await getActiveModel(f.runtime)).model_id, "fixture-model");
    valueOf(await setActiveModel(f.runtime, "second-model", null));
    const reread = valueOf(await getActiveModel(f.runtime));
    assert.equal(reread.model_id, "second-model");
    assert.equal(reread.provider, "deepseek");
});

test("setActiveModel changes only active_model, never credential_id or active_endpoint", async t => {
    const f = await fixture(t);
    const settingsPath = path.join(f.directory, "settings.toml");
    const before = await readFile(settingsPath, "utf8");
    valueOf(await setActiveModel(f.runtime, "second-model", null));
    const after = await readFile(settingsPath, "utf8");
    assert.equal(after, before.replace('active_model = "fixture-model"', 'active_model = "second-model"'));
    assert.deepEqual(valueOf(await listModels(f.runtime)).map(model => model.credential_signature),
        ["fixture-key", "second-key"]);
    valueOf(await setActiveModel(f.runtime, "fixture-model", null));
    assert.equal(await readFile(settingsPath, "utf8"), before);
});

test("Send persists the selected effort for its model and listModels restores it", async t => {
    const f = await fixture(t);
    const settingsPath = path.join(f.directory, "settings.toml");
    const before = await readFile(settingsPath, "utf8");

    valueOf(await setActiveModel(f.runtime, "fixture-model", "high"));
    const after = await readFile(settingsPath, "utf8");
    assert.equal(after, before.replace('reasoning_effort = "medium"', 'reasoning_effort = "high"'));
    assert.equal(valueOf(await getActiveModel(f.runtime)).reasoning_effort, "high");
    assert.equal(valueOf(await listModels(f.runtime))[0].reasoning_effort, "high");
    assert.equal(valueOf(await listModels(f.runtime))[1].reasoning_effort, undefined);

    // Null for a non-reasoning model does not reset the other model's saved preference.
    valueOf(await setActiveModel(f.runtime, "second-model", null));
    valueOf(await setActiveModel(f.runtime, "fixture-model", null));
    assert.equal(await readFile(settingsPath, "utf8"), after);
    valueOf(await setActiveModel(f.runtime, "fixture-model", "high"));
    assert.equal(await readFile(settingsPath, "utf8"), after);

    const rejected = errorOf(await setActiveModel(f.runtime, "fixture-model", "xhigh"));
    assert.equal(rejected.type, "validation_error");
    assert.equal(await readFile(settingsPath, "utf8"), after);
    assert.equal(errorOf(await setActiveModel(f.runtime, "second-model", "high")).type, "validation_error");
    assert.equal(await readFile(settingsPath, "utf8"), after);
});

test("effort can be inserted for a model without a previous default; other model stays unchanged", async t => {
    const f = await fixture(t);
    const settingsPath = path.join(f.directory, "settings.toml");
    const base = await readFile(settingsPath, "utf8");
    const source = base.replace('name = "Second Model"\n', 'name = "Second Model"\nreasoning_efforts = ["low", "high"]\n');
    await writeFile(settingsPath, source);

    valueOf(await setActiveModel(f.runtime, "second-model", "high"));
    const after = await readFile(settingsPath, "utf8");
    assert.equal(after, source
        .replace('active_model = "fixture-model"', 'active_model = "second-model"')
        .replace('[[model]]\nactive_endpoint = "https://api.deepseek.com/responses"',
            '[[model]]\nreasoning_effort = "high"\nactive_endpoint = "https://api.deepseek.com/responses"'));
    assert.deepEqual(valueOf(await listModels(f.runtime)).map(model => model.reasoning_effort), ["medium", "high"]);

    // The editor must retain Windows line endings and any unrelated settings.
    const windowsSource = source.replaceAll("\n", "\r\n");
    await writeFile(settingsPath, windowsSource);
    valueOf(await setActiveModel(f.runtime, "fixture-model", "low"));
    assert.equal(await readFile(settingsPath, "utf8"),
        windowsSource.replace('reasoning_effort = "medium"', 'reasoning_effort = "low"'));
});

test("set_active_model takes exactly three positional args; null for unsupported models", async t => {
    const f = await fixture(t);
    const plugin = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const api = plugin.apis.find(entry => entry.name === "set_active_model");
    assert.ok(api);
    valueOf(valueOf(await api.invoke({
        runtime_config_path: f.runtime, model_id: "fixture-model", reasoning_effort: "low",
    })));
    assert.equal(valueOf(await getActiveModel(f.runtime)).reasoning_effort, "low");
    valueOf(valueOf(await plugin.call("set_active_model", f.runtime, "second-model", null)));
    assert.equal(valueOf(await getActiveModel(f.runtime)).model_id, "second-model");
    assert.equal(valueOf(await listModels(f.runtime))[0].reasoning_effort, "low");
    assert.equal((await plugin.call("set_active_model", f.runtime, "second-model")).error?.type, "protocol_error");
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
    assert.equal(config.model.id, "second-model");
    assert.deepEqual(config.conversation.history, history);
    assert.deepEqual(config.conversation.current, sessionCurrent);
});

test("V2 protocol history policy strips thinking only from the model-facing projection", async t => {
    const f = await fixture(t);
    const settingsPath = path.join(f.directory, "settings.toml");
    const settings = await readFile(settingsPath, "utf8");
    await writeFile(settingsPath, settings.replace(
        'active_endpoint = "https://api.openai.com/v1/responses"\n',
        'active_endpoint = "https://api.openai.com/v1/responses"\ninclude_thinking_in_history = false\n',
    ));
    const history = [
        { role: "user", content: "previous" },
        { role: "assistant", reasoning: "secret", reasoning_content: "secret" },
        { role: "assistant", content: "answer", reasoning_content: "internal", tool_calls: [
            { id: "call-1", type: "function", function: { name: "read", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "call-1", content: "done" },
    ];
    const current = { provider: "openai", model_id: "fixture-model", messages: [
        { role: "assistant", content: "continuation", reasoning_content: "secret" },
        { role: "user", content: "question" },
    ] };
    const mapped = valueOf(await buildSessionConfig({
        workspace_path: f.workspace, runtime_config_path: f.runtime,
        model_id: "fixture-model", history, session_current: current,
    }));
    assert.equal(mapped.protocol.include_thinking_in_history, false);
    assert.deepEqual(mapped.conversation.history, [
        history[0], { role: "assistant", content: "answer", tool_calls: history[2].tool_calls }, history[3],
    ]);
    assert.deepEqual(mapped.conversation.current, {
        ...current, messages: [{ role: "assistant", content: "continuation" }, current.messages[1]],
    });
    assert.equal(history[1].reasoning_content, "secret");
    assert.equal(current.messages[0].reasoning_content, "secret");

    // A setting of true must preserve the original DB projections.
    await writeFile(settingsPath, (await readFile(settingsPath, "utf8"))
        .replace("include_thinking_in_history = false", "include_thinking_in_history = true"));
    const enabled = valueOf(await buildSessionConfig({
        workspace_path: f.workspace, runtime_config_path: f.runtime,
        model_id: "fixture-model", history, session_current: current,
    }));
    assert.equal(enabled.protocol.include_thinking_in_history, true);
    assert.equal(enabled.conversation.history, history);
    assert.equal(enabled.conversation.current, current);

    await writeFile(settingsPath, (await readFile(settingsPath, "utf8"))
        .replace("include_thinking_in_history = true", 'include_thinking_in_history = "false"'));
    const invalid = await buildSessionConfig({
        workspace_path: f.workspace, runtime_config_path: f.runtime,
        model_id: "fixture-model", history, session_current: current,
    });
    assert.equal(invalid.error?.type, "configuration_error");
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

        assert.equal(mapped.runtime.filesystem_access, filesystemAccess);
        assert.equal(mapped.runtime.network_access, network);
        assert.equal(mapped.runtime.workspace_registry_mode, "refresh");
        assert.equal(mapped.runtime.workspace_path, f.workspace);
        assert.equal(mapped.runtime.settings_path, path.resolve(f.runtime));
        assert.equal(mapped.conversation.compaction_prompt, "fixture compaction prompt");
        assert.deepEqual(mapped.tools.definitions, []);

        assert.equal(mapped.workspace_registration, undefined);
        assert.equal(mapped.sandbox_config, undefined);
        assert.equal(mapped.apply, undefined);
        assert.equal(mapped.conversation.history, undefined);
        assert.equal(mapped.conversation.current, undefined);

        const command = valueOf(registerSession(1, {
            ...mapped,
            conversation: { ...mapped.conversation, history: [], current: { messages: [] } },
        }, true));
        assert.equal(command[0], 1n);
        assert.equal(command[1], 1);
        assert.equal(command[2].runtime.apply, true);
        assert.equal(command[2].runtime.filesystem_access, filesystemAccess);
        assert.equal(command[2].runtime.network_access, network);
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
    assert.equal(mapped.runtime.filesystem_access, "read_only");
    assert.equal(mapped.runtime.network_access, "none");
    assert.equal(mapped.runtime.workspace_registry_mode, "reconcile");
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
