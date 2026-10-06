import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PluginRegistry } from "@hh/plugin-loader";
import { plugin } from "../dist/index.js";
import { sessionCurrentFromText } from "../dist/session_current.js";
import { errorOf, valueOf } from "./support.mjs";

test("session current helper wraps plain text as one OpenAI-compatible user message", () => {
    assert.deepEqual(valueOf(sessionCurrentFromText("hello")), {
        messages: [{ role: "user", content: "hello" }],
    });
    assert.deepEqual(valueOf(sessionCurrentFromText("")), {
        messages: [{ role: "user", content: "" }],
    });
});

test("session_current_from_text is exposed through the plugin manifest", async () => {
    const loaded = valueOf(await new PluginRegistry().load(fileURLToPath(new URL("../plugin.json", import.meta.url))));
    const result = valueOf(await loaded.call("session_current_from_text", "plain text"));
    assert.deepEqual(valueOf(result), {
        messages: [{ role: "user", content: "plain text" }],
    });
});

test("direct helper rejects non-string input with HHError", async () => {
    const error = errorOf(await plugin.invoke({ api: 28, input: { text: 1 } }));
    assert.equal(error.source, "session_api");
    assert.equal(error.operation, "session_current_from_text");
    assert.equal(error.type, "validation_error");
    assert.deepEqual(error.data, [{ field: "text", value: 1 }]);
});
