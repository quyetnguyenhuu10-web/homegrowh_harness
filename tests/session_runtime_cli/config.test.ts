import assert from "node:assert/strict";
import { test } from "node:test";
import type { HHError } from "@hh/plugin-loader";
import { workspaceRegistryMode } from "./config.ts";

test("CLI defaults to reconcile and preserves both explicit modes", () => {
    assert.equal(workspaceRegistryMode(), "reconcile");
    assert.equal(workspaceRegistryMode(undefined), "reconcile");
    for (const mode of ["refresh", "reconcile"]) assert.equal(workspaceRegistryMode(mode), mode);
});

test("CLI rejects legacy booleans and invalid modes as six-field errors", () => {
    for (const value of [true, false, "reuse", "true", "false", "", "REFRESH", null, 1, {}]) {
        assert.throws(() => workspaceRegistryMode(value), (error: unknown) => {
            assert.deepEqual(error, {
                source: "session_runtime_cli", operation: "load_runtime_config", type: "configuration_error",
                message: "workspace_registry_mode must be refresh or reconcile",
                data: [{ field: "workspace_registry_mode", value }], causes: [],
            } satisfies HHError);
            return true;
        });
    }
});
