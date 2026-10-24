import assert from "node:assert/strict";
import { test } from "node:test";
import { projectThinkingCurrent, projectThinkingHistory } from "../dist/history_policy.js";

test("disabled thinking replay removes reasoning but retains content, tools and order", () => {
    const history = [
        { role: "user", content: "question" },
        { role: "assistant", reasoning: "trace", reasoning_content: "trace" },
        { role: "assistant", content: "answer", reasoning_content: "private", tool_calls: [
            { id: "c1", function: { name: "read", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        { role: "assistant", content: "follow-up", reasoning_details: [{ type: "text", text: "x" }] },
    ];
    const current = { provider: "openai", messages: [
        { role: "assistant", reasoning_content: "current" },
        { role: "user", content: "continue" },
    ] };
    assert.deepEqual(projectThinkingHistory(history, false), [
        history[0],
        { role: "assistant", content: "answer", tool_calls: history[2].tool_calls },
        history[3],
        { role: "assistant", content: "follow-up" },
    ]);
    assert.deepEqual(projectThinkingCurrent(current, false), {
        provider: "openai", messages: [current.messages[1]],
    });
    assert.equal(history[1].reasoning_content, "trace");
    assert.equal(current.messages[0].reasoning_content, "current");
    assert.equal(projectThinkingHistory(history, true), history);
    assert.equal(projectThinkingCurrent(current, true), current);
});

test("enabled thinking replay treats thinking as optional: no field, no synthesis, no error", () => {
    const history = [
        { role: "user", content: "question" },
        { role: "assistant", content: "answer" },
        { role: "assistant", tool_calls: [{ id: "call", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call", content: "result" },
    ];
    const current = { model_id: "fixture", messages: [{ role: "user", content: "continue" }] };
    assert.equal(projectThinkingHistory(history, true), history);
    assert.equal(projectThinkingCurrent(current, true), current);
    assert.deepEqual(projectThinkingHistory(history, false), history);
    assert.deepEqual(projectThinkingCurrent(current, false), current);
    assert.doesNotMatch(JSON.stringify(projectThinkingHistory(history, true)), /reasoning/);
});
