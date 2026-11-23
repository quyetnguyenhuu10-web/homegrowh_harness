import test from "node:test";
import assert from "node:assert/strict";
import { externalToolResult } from "../dist/commands.js";

test("trusted Extension* children can stage their result under an Execute provider call", () => {
    const result = { value: { results: [{ id: "one", value: { installed: true }, error: null }] }, error: null };
    assert.deepEqual(externalToolResult(2n, 5n, 0n, "provider-execute-1", "Execute", result), {
        value: [2n, 17, {
            turn_id: 5n, tool_index: 0n, tool_call_id: "provider-execute-1",
            tool_name: "Execute", result,
        }],
        error: null,
    });
});

test("trusted result staging preserves the other extension names", () => {
    for (const name of ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]) {
        const result = { value: null, error: {
            source: "desktop_session", operation: name, type: "validation_error",
            message: "Invalid extension arguments", data: [], causes: [],
        } };
        assert.equal(externalToolResult(2n, 5n, 0n, "provider-tool-1", name, result).error, null);
    }
});

test("the client accepts any provider function name but rejects missing identity and invalid Result envelopes", () => {
    const good = { value: { results: [] }, error: null };
    for (const name of ["read", "ToolCatalog", "Execute"]) {
        const staged = externalToolResult(2n, 5n, 0n, "provider-tool-1", name, good);
        assert.equal(staged.error, null, "Function name admission belongs to the correlated native Session");
    }
    for (const [callId, name, result] of [
        ["", "Execute", good],
        ["provider-tool-1", "", good],
        ["provider-tool-1", "Execute", { value: null, error: null }],
        ["provider-tool-1", "Execute", { value: { results: [] }, error: {} }],
        ["provider-tool-1", "Execute", { value: null }],
    ]) {
        assert.equal(externalToolResult(2n, 5n, 0n, callId, name, result).value, null);
    }
});
