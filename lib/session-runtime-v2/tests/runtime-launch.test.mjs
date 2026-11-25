import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openRuntime, receiveRuntime, closeRuntime } from "../dist/session_api.public.js";
import { runtimeExecutableRequirement } from "../dist/settings.js";
import { RuntimeHost } from "../dist/session_api.public.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binaryDir = existsSync(join(root, "build", "Debug", "homegrowth_harness.exe"))
    ? join(root, "build", "Debug") : join(root, "executable");
const harness = join(binaryDir, "homegrowth_harness.exe");
const legacy = join(binaryDir, "session_runtime_v2.exe");

async function makeSettings(t, path, argumentsValue) {
    const dir = await mkdtemp(join(tmpdir(), "hh-session-v2-launch-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const settings = join(dir, "runtimev2.toml");
    await writeFile(settings, '[runtime]\n' +
        `session_runtime_executable = { path = ${JSON.stringify(path.replaceAll("\\", "/"))}${argumentsValue === undefined
            ? "" : `, arguments = ${JSON.stringify(argumentsValue)}`} }\n`);
    return settings;
}

test("V2 opens and closes a real Message Hub handshake using homegrowth_harness argv", { timeout: 60000 }, async t => {
    const settings = await makeSettings(t, harness, ["--", "session_runtime_v2"]);
    const loaded = await runtimeExecutableRequirement(settings, "session_runtime_executable", "session_runtime_v2");
    assert.deepEqual(loaded.value, { path: harness.replaceAll("\\", "/"), arguments: ["--", "session_runtime_v2"] });
    const opened = await openRuntime(settings);
    assert.equal(opened.error, null, JSON.stringify(opened.error));
    try {
        const ready = await receiveRuntime(opened.value.runtime_id);
        assert.equal(ready.error, null);
        assert.equal(ready.value.kind, "ready");
        assert.equal(ready.value.protocol_version, 5);
    } finally {
        const closed = await closeRuntime(opened.value.runtime_id);
        assert.equal(closed.error, null, JSON.stringify(closed.error));
    }
});

test("V2 old path-only setting redirects to homegrowth_harness and starts successfully", { timeout: 60000 }, async t => {
    const settings = await makeSettings(t, legacy);
    const loaded = await runtimeExecutableRequirement(settings, "session_runtime_executable", "session_runtime_v2");
    assert.deepEqual(loaded.value, { path: harness, arguments: ["--", "session_runtime_v2"] });
    const opened = await openRuntime(settings);
    assert.equal(opened.error, null, JSON.stringify(opened.error));
    try {
        const ready = await receiveRuntime(opened.value.runtime_id);
        assert.equal(ready.error, null);
        assert.equal(ready.value.protocol_version, 5);
    } finally {
        const closed = await closeRuntime(opened.value.runtime_id);
        assert.equal(closed.error, null, JSON.stringify(closed.error));
    }
});

test("V2 malformed arguments fail before spawn and native ENOENT propagates with causes intact", { timeout: 20000 }, async t => {
    const malformed = await makeSettings(t, harness, ["--", 25]);
    const invalid = await openRuntime(malformed);
    assert.equal(invalid.error.type, "configuration_error");
    assert.equal(invalid.error.data[0].field, "runtime.session_runtime_executable.arguments");
    assert.deepEqual(invalid.error.causes, []);

    const missing = join(tmpdir(), "nonexistent-runtime-" + process.pid + ".exe");
    const pathOnly = await makeSettings(t, missing);
    const failed = await openRuntime(pathOnly);
    assert.equal(failed.error.operation, "open_runtime");
    assert.ok(failed.error.data.some(item => item?.code === "ENOENT"));
    assert.deepEqual(failed.error.causes, []);

    const host = new RuntimeHost();
    const badPrefix = await host.openRuntime({ path: harness, arguments: ["--", "unknown_role"] });
    assert.equal(badPrefix.error.operation, "open_runtime");
    assert.equal(badPrefix.error.type, "state_error");
    assert.ok(badPrefix.error.data.some(item => item?.exit_code !== undefined));
});
