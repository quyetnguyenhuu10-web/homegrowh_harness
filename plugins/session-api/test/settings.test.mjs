import assert from "node:assert/strict";
import test from "node:test";
import { writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { runtimeRequirement } from "../dist/settings.js";
import { normalizeError } from "../dist/error.js";
import { errorOf, valueOf } from "./support.mjs";

async function settingsFor(t, mode) {
    const settings = fileURLToPath(new URL(`./fixtures/mode-settings-${randomUUID()}.toml`, import.meta.url));
    t.after(async () => {
        try { await rm(settings, { force: true }); }
        catch (error) { throw normalizeError(error, "test_settings_cleanup", "system_error", [{ path: settings }]); }
    });
    try {
        await writeFile(settings, `[runtime]\n${mode}\n` +
            'session_runtime_executable = { path = "../fixture-runtime" }\n' +
            'credential_executable = { path = "../fixture-credential" }\n', "utf8");
    } catch (error) {
        throw normalizeError(error, "test_settings_write", "system_error", [{ path: settings }]);
    }
    return settings;
}

test("runtime configuration accepts both string modes for runtime and credential paths", async t => {
    for (const mode of ["refresh", "reconcile"]) {
        const settings = await settingsFor(t, `refresh = "${mode}"`);
        for (const field of ["session_runtime_executable", "credential_executable"]) {
            const expected = path.resolve(path.dirname(settings), field === "session_runtime_executable"
                ? "../fixture-runtime" : "../fixture-credential");
            assert.equal(valueOf(await runtimeRequirement(settings, field)), expected);
        }
    }
});

test("runtime configuration rejects boolean, missing and unsupported modes with field and original value", async t => {
    for (const [entry, value] of [["refresh = true", true], ["refresh = false", false],
        ['refresh = "reuse"', "reuse"], ['refresh = ""', ""],
        ['refresh = "true"', "true"], ['refresh = "REFRESH"', "REFRESH"],
        ["refresh = 1", 1], ["refresh = []", []], ["", null]]) {
        const settings = await settingsFor(t, entry);
        const error = errorOf(await runtimeRequirement(settings, "session_runtime_executable"));
        assert.equal(error.source, "session_api");
        assert.equal(error.operation, "load_runtime_requirements");
        assert.equal(error.type, "configuration_error");
        assert.deepEqual(error.data, [{ path: settings, field: "runtime.refresh", value }]);
        assert.deepEqual(error.causes, []);
    }
});

test("runtime configuration preserves native read errors in the canonical error envelope", async () => {
    const settings = fileURLToPath(new URL(`./fixtures/missing-settings-${randomUUID()}.toml`, import.meta.url));
    const error = errorOf(await runtimeRequirement(settings, "session_runtime_executable"));
    assert.equal(error.operation, "load_runtime_requirements");
    assert.ok(error.data.some(data => data?.code === "ENOENT" && data.path === settings && typeof data.errno === "number"));
    assert.ok(error.data.some(data => typeof data?.stack === "string"));
});
