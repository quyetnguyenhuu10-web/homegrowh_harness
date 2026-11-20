import { test } from "node:test";
import assert from "node:assert/strict";
import { createPluginRuntime, PluginRegistry, PluginErrorQueue } from "../dist/index.js";
import { is_hh_error, normalize_error, encodeValue } from "../../error_contract/error.mjs";

test("Plugin Loader and independent consumers use one canonical HHError implementation", () => {
    const { is_hh_error: loaderIsError, normalize_error: loaderNormalize, registry,
        createErrorQueue } = createPluginRuntime({ is_hh_error, normalize_error });
    assert.strictEqual(loaderIsError, is_hh_error);
    assert.strictEqual(loaderNormalize, normalize_error);
    assert.ok(registry);
    assert.equal(createErrorQueue().push({ source: "test", operation: "x", type: "error",
        message: "ok", data: [], causes: [] }).source, "test");
    const original = {
        source: "native", operation: "read", type: "io_error",
        message: "broken pipe", data: [{ code: 109n }], causes: [
            { source: "ipc", operation: "receive", type: "system_error",
                message: "pipe", data: [{ errno: 109 }], causes: [] },
        ],
    };
    assert.strictEqual(is_hh_error(original), true);
    assert.strictEqual(normalize_error(original, { source: "host", operation: "receive" }), original);
    assert.strictEqual(loaderNormalize(original, { source: "plugin", operation: "invoke" }), original);
    const native = new Error("failure", { cause: original });
    const forwarded = loaderNormalize(native, { source: "host", operation: "request" });
    assert.deepEqual(Object.keys(forwarded).sort(), [
        "causes", "data", "message", "operation", "source", "type",
    ]);
    assert.strictEqual(forwarded.causes[0], original);
    assert.deepEqual(encodeValue(10n), { value_type: "bigint", value: "10" });
});

test("registry and error queue reject missing normalization capabilities rather than installing a fallback", () => {
    assert.throws(() => new PluginRegistry(), /canonical ErrorPort/);
    assert.throws(() => new PluginErrorQueue(), /canonical ErrorPort/);
    assert.throws(() => createPluginRuntime({ normalize_error }), /canonical ErrorPort/);
});
