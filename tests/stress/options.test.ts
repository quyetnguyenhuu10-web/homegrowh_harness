import assert from "node:assert/strict";
import { test } from "node:test";
import type { HHError } from "@hh/error-contract";
import { parseOptions } from "./options.ts";

const defaults = { workspace: "test-workspace", settings: "runtime.toml" };

test("stress defaults to reconcile and accepts only explicit registry modes", () => {
    assert.equal(parseOptions([], defaults).workspaceRegistryMode, "reconcile");
    for (const mode of ["refresh", "reconcile"]) {
        assert.equal(parseOptions([`--workspace-registry-mode=${mode}`], defaults).workspaceRegistryMode, mode);
    }
});

test("stress rejects booleans and unsupported registry modes with the exact option value", () => {
    for (const value of ["true", "false", "reuse", "", "REFRESH", "null", "refresh=extra"]) {
        assert.throws(() => parseOptions([`--workspace-registry-mode=${value}`], defaults), (error: unknown) => {
            assert.deepEqual(error, {
                source: "stress_harness", operation: "parse_options", type: "configuration_error",
                message: "--workspace-registry-mode must be refresh or reconcile",
                data: [{ field: "--workspace-registry-mode", value }], causes: [],
            } satisfies HHError);
            return true;
        });
    }
});

test("stress retains multi-session startup constraints and caller paths", () => {
    const options = parseOptions(["--sessions=2", "--cases=2"], defaults);
    assert.equal(options.settings, defaults.settings);
    assert.equal(options.workspace, defaults.workspace);
    assert.throws(() => parseOptions(["--sessions=2", "--cases=1"], defaults), (error: unknown) => {
        const structured = error as HHError;
        assert.equal(structured.type, "configuration_error");
        assert.deepEqual(structured.data, [{ field: "--cases", value: 1 }]);
        assert.deepEqual(structured.causes, []);
        return true;
    });
});
