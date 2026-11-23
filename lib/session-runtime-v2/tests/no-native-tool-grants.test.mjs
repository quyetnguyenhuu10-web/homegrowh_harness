import test from "node:test";
import assert from "node:assert/strict";
import * as commands from "../dist/commands.js";
import { sessionRuntime, invokeSessionRuntime } from "../dist/session_api.public.js";

test("native Session command encoder has no filesystem or unsandboxed Terminal grant", () => {
    assert.equal("grantSandboxWrite" in commands, false);
    assert.equal("grantTerminalUnsandboxed" in commands, false);
    assert.equal("grantSandboxWrite" in sessionRuntime, false);
    assert.equal("grantTerminalUnsandboxed" in sessionRuntime, false);
});

test("retired native grant opcodes are rejected instead of silently granting rights", async () => {
    const grant = { runtime_id: 1n, command_id: 7n, turn_id: 12n,
        tool_index: 4n, child_indices: [0n, 3n], path: "D:\\OtherWorkspace" };
    for (const name of ["grant_sandbox_write", "grant_terminal_unsandboxed"]) {
        const response = await invokeSessionRuntime(name, grant);
        assert.equal(response.value, null);
        assert.equal(response.error?.type, "validation_error");
    }
});
