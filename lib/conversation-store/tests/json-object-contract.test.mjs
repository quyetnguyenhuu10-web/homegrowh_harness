import assert from "node:assert/strict";
import { test } from "node:test";
import { isJsonObject as compatibility } from "../dist/json_object.js";
import { isJsonObject as shared } from "../dist/json_object.shared_leaf.js";

test("canonical JSON object guard preserves identity and value classification", () => {
    assert.strictEqual(compatibility, shared);
    for (const valid of [{}, { data: 0 }, Object.create(null), new Date(0)]) {
        assert.equal(shared(valid), true);
    }
    for (const invalid of [null, undefined, false, true, 0, 1n, "x", [], [1]]) {
        assert.equal(shared(invalid), false);
    }
});
