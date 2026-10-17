import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    appendEvent, getSessionCurrent, materializeNormalizedHistory,
    readMessageBody, readNormalizedHistory, readProtocolHistory,
} from "../dist/store.js";
import { assertLinkedFunctionOutputs } from "../dist/vendor_history.js";

function event(sequence, source, type, data, stream = undefined) {
    return {
        kind: "event", sequence: BigInt(sequence), timestamp_ms: BigInt(sequence),
        source, level: 2, type, references: stream ? [{ type: "stream_id", value: stream }] : [],
        data,
    };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "hh-db-tool-groups-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return { directory, file: "conversation.db" };
}

function call(id, name, group) {
    return { id, type: "function",
        function: { name, arguments: JSON.stringify({ group }) } };
}

function nativeCall(sequence, id, name, group, stream) {
    return event(sequence, "provider", "protocol_snapshot", {
        type: "response.output_item.done", output_index: 0,
        item: { type: "function_call", call_id: id, name,
            arguments: JSON.stringify({ group }), status: "completed" },
    }, stream);
}

function result(sequence, id, status, group) {
    // Exact Session ToolCallHandler::group_result shape after JSON serialization.
    return event(sequence, "sessions_v2", "tool_result", {
        call_id: id,
        result: { role: "tool", tool_call_id: id,
            content: JSON.stringify({ status, group }) },
    });
}

test("LoadTool and UnloadTool preserve one call/result pair across persisted sends", async t => {
    const { directory, file } = await fixture(t);
    const append = async raw => appendEvent(directory, file, raw);
    await append(event(1, "host_cli", "user_message", { content: "load tools", model_id: "model" }));
    await append(nativeCall(2, "call_load", "LoadTool", "standard", "provider-request-1"));
    await append(event(3, "sessions_v2", "tool_snapshot", {
        turn_id: 1, tool_index: 0, ready: true, tool_call: call("call_load", "LoadTool", "standard"),
    }));
    await append(result(4, "call_load", "loaded", "standard"));
    await append(nativeCall(5, "call_unload", "UnloadTool", "standard", "provider-request-2"));
    await append(event(6, "sessions_v2", "tool_snapshot", {
        turn_id: 2, tool_index: 0, ready: true, tool_call: call("call_unload", "UnloadTool", "standard"),
    }));
    await append(result(7, "call_unload", "unloaded", "standard"));
    await append(event(8, "provider", "content_snapshot",
        { phase: "request", content: "finished" }, "provider-request-3"));
    await append(event(9, "host_cli", "user_message", { content: "next Send", model_id: "model" }));

    const rawHistory = await readMessageBody(directory, file);
    assert.deepEqual(rawHistory.messages.filter(item => item.role === "tool")
        .map(item => item.tool_call_id), ["call_load", "call_unload"]);
    assert.equal(await getSessionCurrent(directory, file) === null, false);
    const checkpoint = await materializeNormalizedHistory(directory, file);
    const normalized = await readNormalizedHistory(directory, file);
    assert.equal(checkpoint.message_count, normalized.messages.length);
    assert.deepEqual(normalized.messages
        .filter(item => item.role === "assistant" && Array.isArray(item.tool_calls))
        .flatMap(item => item.tool_calls.map(c => c.id)), ["call_load", "call_unload"]);
    assert.deepEqual(normalized.messages.filter(item => item.role === "tool")
        .map(item => item.tool_call_id), ["call_load", "call_unload"]);

    const responses = await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/responses");
    assert.deepEqual(responses.input.filter(item =>
        item.type === "function_call" || item.type === "function_call_output")
        .map(item => [item.type, item.call_id]), [
            ["function_call", "call_load"],
            ["function_call_output", "call_load"],
            ["function_call", "call_unload"],
            ["function_call_output", "call_unload"],
        ]);
    const chat = await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/chat/completions");
    assert.deepEqual(chat.messages.filter(item => item.role === "tool")
        .map(item => item.tool_call_id), ["call_load", "call_unload"]);
});

test("incomplete LoadTool from cancelled Send gets explicit failure only after next user", async t => {
    const { directory, file } = await fixture(t);
    await appendEvent(directory, file, event(1, "host_cli", "user_message",
        { content: "enable", model_id: "model" }));
    await appendEvent(directory, file, nativeCall(2,
        "call_unfinished", "LoadTool", "standard", "provider-request"));
    await appendEvent(directory, file, event(3, "sessions_v2", "tool_snapshot", {
        turn_id: 1, tool_index: 0, ready: true,
        tool_call: call("call_unfinished", "LoadTool", "standard"),
    }));
    await appendEvent(directory, file, event(4, "sessions_v2", "request_failed",
        { error: { source: "sessions_v2", operation: "request", type: "cancelled",
            message: "Cancelled", data: [], causes: [] } }));
    // Before a later user, the call is still in-flight and must not be repaired.
    const active = await readNormalizedHistory(directory, file);
    assert.equal(active.messages[1].tool_calls[0].id, "call_unfinished");
    assert.equal(active.messages.some(item => item.role === "tool"), false);
    await assert.rejects(readProtocolHistory(directory, file,
        "https://api.openai.com/v1/responses"), /Missing tool output.*call_unfinished/);

    await appendEvent(directory, file, event(5, "host_cli", "user_message",
        { content: "next Send", model_id: "model" }));

    const normalized = await readNormalizedHistory(directory, file);
    assert.equal(normalized.messages[1].tool_calls[0].id, "call_unfinished");
    assert.deepEqual(normalized.messages.map(item => item.role), ["user", "assistant", "tool"]);
    const errorOutput = normalized.messages[2];
    assert.equal(errorOutput.tool_call_id, "call_unfinished");
    const content = JSON.parse(errorOutput.content);
    assert.equal(content.tool, "unresolved");
    assert.equal(content.results[0].ok, false);
    assert.equal(content.results[0].value, null);
    assert.equal(content.results[0].error.source, "database");
    assert.equal(content.results[0].error.operation, "replay_unfinished_call");
    assert.equal(content.results[0].error.type, "unavailable");
    assert.equal(content.results[0].error.data[0].persisted, false);
    assert.deepEqual(await readMessageBody(directory, file), normalized);
    const count = await materializeNormalizedHistory(directory, file);
    assert.equal(count.row_position, 5n,
        "Repair must not insert a persisted row or invalidate the Host checkpoint");
    assert.equal(count.message_count, 3);
    assert.deepEqual((await readNormalizedHistory(directory, file)).messages, normalized.messages,
        "Recovery must be deterministic across repeated history materialization");

    const responses = await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/responses");
    assert.deepEqual(responses.input.filter(item =>
        item.type === "function_call" || item.type === "function_call_output")
        .map(item => [item.type, item.call_id]), [
            ["function_call", "call_unfinished"],
            ["function_call_output", "call_unfinished"],
        ]);
    const chat = await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/chat/completions");
    assert.equal(chat.messages.at(-1).tool_call_id, "call_unfinished");
    assert.equal(JSON.parse(chat.messages.at(-1).content).results[0].ok, false);
});

test("repair only the missing member of a multi-tool response and reject duplicate IDs", async t => {
    const { directory, file } = await fixture(t);
    await appendEvent(directory, file, event(1, "host_cli", "user_message",
        { content: "load both", model_id: "model" }));
    for (const [i, id, name] of [[2, "call_load", "LoadTool"], [3, "call_unload", "UnloadTool"]]) {
        await appendEvent(directory, file, event(i, "sessions_v2", "tool_snapshot", {
            turn_id: 1, tool_index: i - 2, ready: true,
            tool_call: call(id, name, "standard"),
        }));
    }
    await appendEvent(directory, file, result(4, "call_load", "loaded", "standard"));
    await appendEvent(directory, file, event(5, "host_cli", "user_message",
        { content: "next Send", model_id: "model" }));
    const history = (await readNormalizedHistory(directory, file)).messages;
    const results = history.filter(row => row.role === "tool");
    assert.deepEqual(results.map(row => row.tool_call_id), ["call_load", "call_unload"]);
    assert.equal(JSON.parse(results[0].content).status, "loaded");
    assert.equal(JSON.parse(results[1].content).results[0].error.type, "unavailable");
    assert.equal((await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/responses")).input
        .filter(row => row.type === "function_call_output").length, 2);

    assert.throws(() => assertLinkedFunctionOutputs([
        { type: "function_call", call_id: "duplicate", name: "LoadTool", arguments: "{}" },
        { type: "function_call", call_id: "duplicate", name: "UnloadTool", arguments: "{}" },
    ]), /Duplicate function_call identity/);
    assert.throws(() => assertLinkedFunctionOutputs([
        { type: "function_call", call_id: "repeated", name: "LoadTool", arguments: "{}" },
        { type: "function_call_output", call_id: "repeated", output: "ok" },
        { type: "function_call_output", call_id: "repeated", output: "again" },
    ]), /Duplicate function_call_output/);
});
