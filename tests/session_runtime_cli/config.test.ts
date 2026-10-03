import assert from "node:assert/strict";
import { test } from "node:test";
import type { HHError } from "@hh/plugin-loader";
import { runtimeConfigInput, workspaceRegistryMode } from "./config.ts";

test("CLI preserves both explicit registration modes", () => {
    for (const mode of ["refresh", "reconcile"]) assert.equal(workspaceRegistryMode(mode), mode);
});

test("CLI rejects legacy booleans and invalid modes as six-field errors", () => {
    for (const value of [undefined, true, false, "reuse", "true", "false", "", "REFRESH", null, 1, {}]) {
        assert.throws(() => workspaceRegistryMode(value), (error: unknown) => {
            assert.deepEqual(error, {
                source: "session_runtime_cli", operation: "load_runtime_config", type: "configuration_error",
                message: "registry_mode must be refresh or reconcile",
                data: [{ field: "registry_mode", value: value ?? null }], causes: [],
            } satisfies HHError);
            return true;
        });
    }
});

test("CLI accepts multiple sessions and only the explicit workspace registrations", () => {
    const sessions = ["first", "second"].map(workspace_path => ({ workspace_path,
        sandbox_config: { read_only: [], read_write: [workspace_path], network: "none" } }));
    const input = { runtime_config_path: "runtime.toml", sessions, workspaces: [] };
    assert.deepEqual(runtimeConfigInput(input), input);
    assert.deepEqual(runtimeConfigInput({ ...input,
        workspaces: [{ path: "independent", filesystem_access: "read_only", network_access: "internet_client", registry_mode: "refresh" }] }).workspaces,
    [{ path: "independent", filesystem_access: "read_only", network_access: "internet_client", registry_mode: "refresh" }]);
});

test("CLI rejects incomplete runtime config and reports the precise registration field", () => {
    const entry = { sandbox_config: { read_only: [], read_write: [], network: "none" } };
    const workspace = { path: "path", filesystem_access: "read_only", network_access: "none", registry_mode: "refresh" };
    const input = { runtime_config_path: "runtime.toml", sessions: [entry], workspaces: [] };
    for (const [value, field] of [[{}, "runtime_config_path"], [{ ...input, sessions: [] }, "sessions"],
        [{ ...input, workspaces: undefined }, "workspaces"],
        [{ ...input, sessions: [{}] }, "sessions[0].sandbox_config"],
        [{ ...input, sessions: [{ config: entry, requested_permissions: entry.sandbox_config }] }, "sessions[0].config"],
        [{ ...input, sessions: [{ ...entry, workspace_registry_mode: "refresh" }] }, "sessions[0].workspace_registry_mode"],
        [{ ...input, sessions: [{ ...entry, sandbox_config: {} }] }, "sessions[0].sandbox_config.network"],
        [{ ...input, workspaces: [{ ...workspace, registry_mode: undefined }] }, "workspaces[0].registry_mode"],
        [{ ...input, workspaces: [{ ...workspace, filesystem_access: "default" }] }, "workspaces[0].filesystem_access"],
        [{ ...input, workspaces: [{ ...workspace, network_access: undefined }] }, "workspaces[0].network_access"],
        [{ ...input, workspaces: [{ ...workspace, access: "read_only" }] }, "workspaces[0].access"]]) {
        assert.throws(() => runtimeConfigInput(value), error => {
            assert.equal((error as HHError).data[0] && ((error as HHError).data[0] as { field: string }).field, field);
            assert.deepEqual(Object.keys(error as object).sort(), ["causes", "data", "message", "operation", "source", "type"]);
            return true;
        });
    }
});
