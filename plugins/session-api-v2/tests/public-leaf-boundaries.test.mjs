import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { plugin } from "../dist/index.js";
import { lastHHErrorFromText } from "../dist/error.shared_leaf.js";
import { isUInt64 } from "../dist/uint64.shared_leaf.js";

const source = path => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

test("manifest entrypoint delegates unchanged API ids and queues complete errors", async () => {
    const manifest = JSON.parse(await readFile(fileURLToPath(new URL("../plugin.json", import.meta.url)), "utf8"));
    const ids = manifest.apis.map(api => api.id).sort((a, b) => a - b);
    assert.deepEqual(ids, [1, 2, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
        20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32]);

    // get_error has an array contract, not a Result envelope.
    await plugin.invoke({ api: 15, input: {} });
    const unsupported = await plugin.invoke({ api: 30, input: {} });
    const invalid = await plugin.invoke({ api: 28, input: { text: 123 } });
    assert.equal(unsupported.error?.type, "validation_error");
    assert.equal(invalid.error?.operation, "session_current_from_text");
    for (const { error } of [unsupported, invalid]) {
        assert.deepEqual(Object.keys(error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort());
    }
    const errors = await plugin.invoke({ api: 15, input: {} });
    assert.deepEqual(errors, [unsupported.error, invalid.error]);
    assert.deepEqual(await plugin.invoke({ api: 15, input: {} }), []);
});

test("shared error and numeric primitives preserve native identity", () => {
    const native = { source: "native", operation: "CreateFileW", type: "system_error",
        message: "Access denied", data: [{ code: 5 }], causes: [] };
    assert.deepEqual(lastHHErrorFromText(`diagnostic line\r\n${JSON.stringify(native)}\n`), native);
    assert.equal(lastHHErrorFromText("diagnostic only"), null);
    assert.equal(isUInt64(0), true);
    assert.equal(isUInt64((1n << 64n) - 1n), true);
    assert.equal(isUInt64(1n << 64n), false);
    assert.equal(isUInt64(Number.MAX_SAFE_INTEGER + 1), false);
});

test("independent TS leaves do not import other leaves", async () => {
    // The C++ rule is stricter, but a plugin adapter can still enforce the
    // same flat internal operation graph for its deliberately extracted leaves.
    const leaves = ["commands.ts", "events.ts", "session_current.ts", "settings.ts",
        "history_policy.ts", "model_multimodal.ts", "run_credential.ts",
        "runtime/process.ts", "runtime/hub-transport.ts"];
    for (const path of leaves) {
        const body = await readFile(source(path), "utf8");
        const relativeImports = [...body.matchAll(/\bfrom\s+["'](\.\.?(?:\/[^"']+)+)["']/g)]
            .map(match => match[1]);
        for (const imported of relativeImports) {
            assert.match(imported, /(?:error|uint64)\.shared_leaf\.js$/,
                `${path} must not depend on another leaf: ${imported}`);
        }
    }
    const owner = await readFile(source("runtime/host.public.ts"), "utf8");
    assert.match(owner, /host\.events\.support_public\.js/);
    const events = await readFile(source("runtime/host.events.support_public.ts"), "utf8");
    assert.doesNotMatch(events, /from ["']\.\/(?:entry|reader)\.js["']/);
});
