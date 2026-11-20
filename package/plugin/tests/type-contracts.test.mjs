import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { get_error, failure, success } from "../dist/result.js";
import { SERVICE_PROTOCOL_VERSION, SERVICE_READY_ADDRESS, SERVICE_REQUEST_ADDRESS } from "@hh/plugin/protocol";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

test("Result constructors preserve values and the complete original error by reference", () => {
    const native = { source: "native", operation: "read", type: "system_error",
        message: "Access denied", data: [{ code: 5, path: "fixture", api: "CreateFileW" }], causes: [] };
    const original = { source: "plugin_loader", operation: "invoke", type: "dependency_error",
        message: "Plugin failed", data: [{ pluginId: "fixture" }], causes: [native] };
    const failed = failure(original);
    assert.equal(failed.value, null);
    assert.equal(failed.error, original);
    assert.equal(get_error({ result: failed }), original);
    assert.equal(failed.error.causes[0], native);
    assert.deepEqual(Object.keys(failed.error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
    const value = { payload: new Uint8Array([1, 2]) };
    const ok = success(value);
    assert.equal(ok.value, value);
    assert.equal(get_error({ result: ok }), null);
    assert.equal(SERVICE_PROTOCOL_VERSION, 2);
    assert.equal(SERVICE_READY_ADDRESS, "host.plugin.ready");
    assert.equal(SERVICE_REQUEST_ADDRESS, "plugin.service.requests");
});

test("Loader and Service declaration contracts contain no emitted runtime code", () => {
    for (const file of ["result.contract.ts", "protocol.contract.ts", "loader.contract.ts", "plugin.ts", "error_port.contract.ts"]) {
        const source = readFileSync(join(root, "src", file), "utf8");
        const emitted = stripTypeScriptTypes(source);
        assert.equal(emitted.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "").trim(), "", file);
        // A type-only edge to a runtime implementation still breaks isolation.
        assert.doesNotMatch(source, /from ["'](?:\.\.\/|\.\/)(?:result|protocol|index|error|loader\/registry)\.js["']/, file);
    }
});

test("public and legacy type surfaces stay compatible, including negative Result cases", () => {
    const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
    const result = spawnSync(process.execPath, [tsc, "--project", "tests/contracts/tsconfig.json"], {
        cwd: root, encoding: "utf8", timeout: 60000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
});
