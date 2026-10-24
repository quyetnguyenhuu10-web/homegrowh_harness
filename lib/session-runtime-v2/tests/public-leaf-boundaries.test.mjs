import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { sessionRuntime, sessionModel } from "../dist/index.js";
import { lastHHErrorFromText } from "../dist/error.shared_leaf.js";
import { isUInt64 } from "../dist/uint64.shared_leaf.js";

const source = path => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

test("direct library API preserves typed validation and six-field errors", async () => {
    const invalidText = sessionModel.sessionCurrentFromText(123);
    const invalidApproval = await sessionRuntime.approveTool(1n, 1n, 0n, 0n);
    assert.equal(invalidText.error?.operation, "session_current_from_text");
    assert.equal(invalidApproval.error?.type, "validation_error");
    for (const { error } of [invalidText, invalidApproval]) {
        assert.deepEqual(Object.keys(error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort());
    }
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
    // The C++ rule is stricter, but the TypeScript library can still enforce the
    // same flat internal operation graph for its deliberately extracted leaves.
    const leaves = ["commands.ts", "events.ts", "session_current.ts", "settings.ts",
        "history_policy.ts", "image_history.ts", "model_multimodal.ts", "run_credential.ts",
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
