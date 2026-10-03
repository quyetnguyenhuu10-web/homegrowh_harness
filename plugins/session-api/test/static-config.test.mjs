import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PluginRegistry } from "@hh/plugin-loader";
import { mapStaticConfig } from "../dist/static_config.js";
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
        catch (error) { throw normalizeError(error, "test_static_config_cleanup", "system_error", [{ path: directory }]); }
    });
    try {
        await mkdir(directory);
        await writeFile(runtime, '[runtime]\nconfig_directory = { path = "." }\n' +
            'tool_result_timeout_ms = 1200\nsession_timeout_ms = -1\n');
        await writeFile(path.join(directory, "settings.toml"), 'active_model = "fixture-model"\n' +
            'tool_definitions_path = "tools.json"\n[[model]]\nprovider = "openai"\n' +
            'endpoint = "http://fixture.test"\nmodel_id = "fixture-model"\ncredential_id = "fixture-key"\n' +
            'context_limit = 100\ncompact_threshold = 60\ncompaction_prompt_path = "prompt.txt"\n');
        await writeFile(conversation, '[conversation]\nactive_id = "fixture"\n[conversation.fixture]\n' +
            `sandbox = { registry_mode = "${mode}" }\naccess_defauls = "${access}"\n` +
            'internal_repo = []\nexternal_repo = []\n');
        await writeFile(path.join(directory, "tools.json"), "[]");
        await writeFile(path.join(directory, "prompt.txt"), "fixture compaction prompt");
    } catch (error) {
        throw normalizeError(error, "test_static_config_write", "system_error", [{ path: directory }]);
    }
    return { directory, workspace, runtime, conversation };
}

for (const [access, filesystemAccess, network] of [
    ["read_only", "read_only", "none"], ["approval_required", "read_write", "none"],
    ["full_access", "read_write", "internet_client"],
]) {
    test(`static mapper preserves ${access} requested permissions and separates workspace registration`, async t => {
        const f = await fixture(t, access, "refresh");
        const api = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
        const mapped = valueOf(valueOf(await api.call("map_static_config", f.workspace, f.runtime)));
        assert.deepEqual(mapped.workspace_registration, { path: f.workspace, filesystem_access: filesystemAccess,
            network_access: network, registry_mode: "refresh" });
        assert.deepEqual(mapped.sandbox_config, {
            read_only: filesystemAccess === "read_only" ? [f.workspace] : [],
            read_write: filesystemAccess === "read_write" ? [f.workspace] : [], network,
        });
        assert.equal(mapped.workspace_registry_mode, undefined);
        assert.equal(mapped.config, undefined);
        assert.equal(mapped.requested_permissions, undefined);
        assert.equal(mapped.history, undefined);
        assert.equal(mapped.session_current, undefined);
        assert.equal(mapped.settings_path, f.runtime);
        assert.equal(mapped.compaction_prompt, "fixture compaction prompt");
    });
}

test("static mapper uses an explicit workspace policy and leaves all config files intact", async t => {
    const f = await fixture(t, "full_access");
    const source = '[conversation]\nactive_id = "fixture"\n[conversation.fixture]\n' +
        'sandbox = { registry_mode = "reconcile" }\naccess_defauls = "full_access"\n' +
        `internal_repo = [{ path = ${JSON.stringify(f.workspace.replaceAll("\\", "/"))}, access = "read_only" }]\nexternal_repo = []\n`;
    try { await writeFile(f.conversation, source); }
    catch (error) { throw normalizeError(error, "test_static_config_write", "system_error", [{ path: f.conversation }]); }
    const mapped = valueOf(await mapStaticConfig({ workspace_path: f.workspace, runtime_config_path: f.runtime }));
    assert.equal(mapped.workspace_registration.filesystem_access, "read_only");
    assert.equal(mapped.workspace_registration.network_access, "none");
    try { assert.equal(await readFile(f.conversation, "utf8"), source); }
    catch (error) { throw normalizeError(error, "test_static_config_read", "system_error", [{ path: f.conversation }]); }
});

test("static mapper preserves native read errors and their original path", async t => {
    const f = await fixture(t);
    const missing = path.join(f.directory, "missing-runtime.toml");
    const error = errorOf(await mapStaticConfig({ workspace_path: f.workspace, runtime_config_path: missing }));
    assert.equal(error.operation, "map_static_config");
    assert.equal(error.type, "configuration_error");
    assert.ok(error.data.some(data => data?.code === "ENOENT" && data.path === missing && typeof data.errno === "number"));
});
