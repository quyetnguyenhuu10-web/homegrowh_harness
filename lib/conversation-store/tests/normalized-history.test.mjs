import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { appendEvent, materializeNormalizedHistory, readNormalizedHistory,
    readProtocolHistory, readMessageBody, insertEventAfter, getSessionCurrent } from "../dist/store.js";
import { assertLinkedFunctionOutputs, convertCanonicalHistory, historyRuleForUrl } from "../dist/vendor_history.js";
import { isCanonicalEvent } from "../dist/canonical_event.js";
import { messageBodyFromEvents } from "../dist/message_body.js";

// HH-RAW-NORMALIZED-20261011 — raw protocol snapshots and per-event projections.
function event(sequence, source, type, data, streamId = null) {
    return {
        kind: "event", sequence: BigInt(sequence), timestamp_ms: BigInt(sequence),
        source, level: 2, type,
        references: streamId ? [{ type: "stream_id", value: streamId }] : [],
        data,
    };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "hh-db-canonical-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return { directory, file: "conversation.db" };
}

test("Session V2 raw tool events restore every output through the existing DSL", async t => {
    const { directory, file } = await fixture(t);
    const calls = [
        { id: "call_read", name: "read" },
        { id: "call_image", name: "view_image" },
    ];
    await appendEvent(directory, file, event(1, "host_cli", "user_message",
        { content: "inspect", model_id: "model", provider: "openai" }));
    let sequence = 1;
    for (const [index, call] of calls.entries()) {
        const toolCall = {
            id: call.id, type: "function",
            function: { name: call.name, arguments: "{}" },
        };
        await appendEvent(directory, file, event(++sequence, "provider", "protocol_snapshot", {
            type: "response.output_item.done", output_index: index,
            item: { type: "function_call", call_id: call.id, name: call.name, arguments: "{}" },
        }, "request-" + index));
        await appendEvent(directory, file, event(++sequence, "sessions_v2", "tool_snapshot", {
            tool_index: index, ready: true, turn_id: 1, tool_call: toolCall,
        }));
        await appendEvent(directory, file, event(++sequence, "sessions_v2", "tool_result", {
            call_id: call.id,
            result: { role: "tool", tool_call_id: call.id, content: "result " + call.name },
        }));
    }
    await appendEvent(directory, file, event(++sequence, "host_cli", "user_message",
        { content: "continue", model_id: "model", provider: "openai" }));

    const restored = await readMessageBody(directory, file);
    assert.deepEqual(restored.messages.filter(m => m.role === "tool")
        .map(m => [m.tool_call_id, m.content]), [
            ["call_read", "result read"], ["call_image", "result view_image"],
        ]);
    await materializeNormalizedHistory(directory, file);
    const normalized = await readNormalizedHistory(directory, file);
    assert.deepEqual(normalized.messages.filter(m => m.role === "tool")
        .map(m => m.tool_call_id), ["call_read", "call_image"]);
    const wire = await readProtocolHistory(directory, file, "http://127.0.0.1:20128/v1/responses");
    const outgoing = wire.input.filter(m =>
        m.type === "function_call" || m.type === "function_call_output");
    assert.deepEqual(outgoing.map(m => [m.type, m.call_id]), [
        ["function_call", "call_read"], ["function_call_output", "call_read"],
        ["function_call", "call_image"], ["function_call_output", "call_image"],
    ]);
});

test("view_image tool_result persists its inline bytes in one ordinary row and restores them", async t => {
    const { directory, file } = await fixture(t);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
    const image = { kind: "image_asset", asset_id: "sha256:fixture", sha256: "fixture",
        mime_type: "image/png", size_bytes: png.length };
    const parts = [
        { type: "input_text", text: JSON.stringify(image) },
        { type: "input_image", image_url: "data:image/png;base64," + png.toString("base64") },
    ];
    const tool = { role: "tool", tool_call_id: "view-1", content: parts };
    await appendEvent(directory, file, event(1, "sessions_v2", "tool_result", { call_id: "view-1", result: tool }));
    const db = new DatabaseSync(join(directory, file));
    try {
        const rows = db.prepare("SELECT type, data_json FROM events").all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].type, "tool_result");
        assert.deepEqual(JSON.parse(rows[0].data_json).result, tool);
    } finally { db.close(); }
    await materializeNormalizedHistory(directory, file);
    const restored = await readNormalizedHistory(directory, file);
    assert.equal(restored.messages.length, 1);
    assert.deepEqual(restored.messages[0], tool);
    const recovered = restored.messages[0].content[1].image_url.split(",")[1];
    assert.equal(Buffer.from(recovered, "base64").equals(png), true);
});

test("persisted canonical fragments validate their semantic discriminator and optional fields", () => {
    const valid = { version: 1, origin: "session", action: "content", value: "a\nb",
        outputs: ["content"], message: { role: "assistant", content: "a\nb" } };
    assert.equal(isCanonicalEvent(valid), true);
    for (const malformed of [null, [], {},
        { ...valid, version: 2 }, { ...valid, origin: "other" },
        { ...valid, action: "unknown" }, { ...valid, message: [] },
        { ...valid, outputs: [1] }]) {
        assert.equal(isCanonicalEvent(malformed), false);
    }
});

test("invalid persisted canonical JSON fails until explicitly re-materialized from raw events", async t => {
    const { directory, file } = await fixture(t);
    await appendEvent(directory, file, event(1, "client", "user_message",
        { content: "hello", model_id: "model" }));
    await appendEvent(directory, file, event(2, "provider", "content_snapshot",
        { phase: "request", content: "answer" }, "request"));
    const database = new DatabaseSync(join(directory, file));
    try {
        database.prepare("UPDATE events SET normalized_json = ? WHERE row_position = 2")
            .run(JSON.stringify({ version: 1, action: "content", origin: "invalid", value: "wrong" }));
    } finally { database.close(); }
    await assert.rejects(readNormalizedHistory(directory, file), /invalid normalized_json/);
    await materializeNormalizedHistory(directory, file);
    assert.equal((await readNormalizedHistory(directory, file)).messages[1].content, "answer");
});

test("tool request grouping rejects object-valued turn IDs instead of coercing them", () => {
    const call = { id: "call", type: "function", function: { name: "read", arguments: "{}" } };
    const snapshot = event(1, "sessions", "tool_snapshot", {
        tool_index: 0, turn_id: { unexpected: "object" }, ready: true, tool_call: call,
    });
    assert.throws(() => messageBodyFromEvents([snapshot]), {
        source: "database", operation: "read_message_body", type: "validation_error",
        data: [{ turn_id: { unexpected: "object" } }], causes: [],
    });
    for (const turnId of [1, 1n, "1", undefined]) {
        assert.deepEqual(messageBodyFromEvents([
            { ...snapshot, data: { ...snapshot.data, turn_id: turnId } },
        ]), { messages: [{ role: "assistant", tool_calls: [call] }] });
    }
});

test("history selector validation preserves arrays, null, missing fields, and literal escapes", () => {
    const content = "line one\nline two\\n";
    const rule = { rules: { user: [{ emit: { object: {
        role: { const: "user" }, content: { path: ["parts", 1] },
        nullable: { optional_path: ["nullable"] }, absent: { optional_path: ["missing"] },
    } } }] } };
    assert.deepEqual(convertCanonicalHistory([
        { role: "user", parts: ["ignore", content], nullable: null },
    ], rule), [{ role: "user", content, nullable: null }]);
    for (const selector of [[-1], [0.5], [null], {}]) {
        assert.throws(() => convertCanonicalHistory([{ role: "user" }], {
            rules: { user: [{ emit: { path: selector } }] },
        }), /Protocol JSON path/);
    }
    assert.throws(() => convertCanonicalHistory([{ role: "user", parts: [] }], rule),
        /Required history field/);
});

test("declarative multimodal mapping agrees across vendors and validates inactive branches", () => {
    const dataUrl = "data:image/png;base64,AQIDBA==";
    const canonical = [
        { type: "input_text", text: "Describe this image" },
        { type: "input_image", image_url: dataUrl },
        { type: "text", text: "Already in chat format" },
        { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
        { type: "custom_part", value: 17 },
    ];
    const row = { role: "user", content: canonical };
    const expectedChat = [{ role: "user", content: [
        { type: "text", text: "Describe this image" },
        { type: "image_url", image_url: { url: dataUrl } },
        canonical[2], canonical[3], canonical[4],
    ] }];
    for (const endpoint of [
        "https://api.openai.com/v1/chat/completions",
        "https://api.deepseek.com/chat/completions",
        "https://nano-gpt.com/v1/chat/completions",
    ]) {
        const rule = historyRuleForUrl(endpoint);
        assert.deepEqual(convertCanonicalHistory([row], rule), expectedChat, endpoint);
        assert.deepEqual(convertCanonicalHistory([{ role: "user", content: "plain text" }], rule),
            [{ role: "user", content: "plain text" }]);
        assert.deepEqual(convertCanonicalHistory([{ role: "user", content: null }], rule),
            [{ role: "user", content: null }]);
        assert.deepEqual(convertCanonicalHistory([{ role: "user", content: [] }], rule),
            [{ role: "user", content: [] }]);
        assert.throws(() => convertCanonicalHistory([{ role: "user", content: [
            { type: "input_image" },
        ] }], rule), /Required history field/);
    }
    for (const endpoint of [
        "https://api.openai.com/v1/responses",
        "https://api.deepseek.com/v1/responses",
        "https://nano-gpt.com/v1/responses",
    ]) {
        assert.deepEqual(convertCanonicalHistory([row], historyRuleForUrl(endpoint)), [row],
            `Responses preserves canonical parts at ${endpoint}`);
    }
    assert.equal(canonical[1].image_url, dataUrl, "mapping must never alter input image bytes");

    const mapped = { map_if_array: {
        source: { path: ["content"] },
        cases: [{ when: { path: ["type"], equals: "input_text" },
            emit: { object: { text: { path: ["text"] } } } }],
        otherwise: { path: [] },
    } };
    const configured = { rules: { user: [{ emit: { object: { content: mapped } } }] } };
    assert.deepEqual(convertCanonicalHistory([row], configured), [{ content: [
        { text: "Describe this image" }, ...canonical.slice(1),
    ] }]);
    const malformedCases = structuredClone(configured);
    malformedCases.rules.user[0].emit.object.content.map_if_array.cases = [];
    assert.throws(() => convertCanonicalHistory([{ role: "user", content: "plain" }], malformedCases),
        /nonempty cases/, "validate map cases even if source is scalar");
    const malformedPredicate = structuredClone(configured);
    malformedPredicate.rules.user[0].emit.object.content.map_if_array.cases[0].when.path = "type";
    assert.throws(() => convertCanonicalHistory([], malformedPredicate),
        /Protocol JSON path/, "validate inactive mapping predicates before conversion");
    const malformedOtherwise = structuredClone(configured);
    malformedOtherwise.rules.user[0].emit.object.content.map_if_array.otherwise = { invalid: true };
    assert.throws(() => convertCanonicalHistory([{ role: "user", content: null }], malformedOtherwise),
        /Unknown history expression operator/, "validate even the unvisited fallback");
});

test("each raw event owns its canonical projection and append never destroys earlier rows", async t => {
    const { directory, file } = await fixture(t);
    await appendEvent(directory, file, event(1, "client", "user_message",
        { content: "hello", model_id: "model-a" }));
    await appendEvent(directory, file, event(2, "provider", "content_snapshot",
        { phase: "request", content: "answer" }, "provider-1"));
    await appendEvent(directory, file, event(3, "client", "user_message",
        { content: "new prompt", model_id: "model-b" }));

    const checkpoint = await materializeNormalizedHistory(directory, file);
    assert.equal(checkpoint.row_position, 3n);
    assert.equal(checkpoint.message_count, 2);
    assert.deepEqual(await readNormalizedHistory(directory, file), {
        messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "answer" }],
    });

    const db = new DatabaseSync(join(directory, file));
    const rows = db.prepare("SELECT row_position, type, data_json, normalized_json FROM events ORDER BY row_position").all();
    assert.equal(rows.length, 3, "materialization MUST NOT insert synthetic events");
    assert.deepEqual(rows.map(row => row.type), ["user_message", "content_snapshot", "user_message"]);
    assert.equal(JSON.parse(rows[0].normalized_json).message.role, "user");
    assert.equal(JSON.parse(rows[1].normalized_json).message.content, "answer");
    assert.equal(typeof rows[2].normalized_json, "string");
    assert.equal(JSON.parse(rows[2].data_json).content, "new prompt");
    db.close();

    assert.deepEqual(await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/chat/completions"), {
        messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "answer" }],
    });
    assert.deepEqual(await readProtocolHistory(directory, file,
        "https://api.openai.com/v1/responses"), {
        input: [{ role: "user", content: "hello" }, { role: "assistant", content: "answer" }],
    });

    await appendEvent(directory, file, event(4, "sessions", "request_finished", {}));
    assert.equal((await readNormalizedHistory(directory, file)).messages.length, 2,
        "The pending current user is excluded, and non-history events do not erase prior rows");
    await materializeNormalizedHistory(directory, file);
    assert.equal((await readNormalizedHistory(directory, file)).messages.length, 2);
});

test("insert-after preserves per-event projections and old SQLite databases are migrated", async t => {
    const { directory, file } = await fixture(t);
    const database = new DatabaseSync(join(directory, file));
    database.exec(`CREATE TABLE events (
        row_position INTEGER PRIMARY KEY, kind TEXT NOT NULL, sequence TEXT NOT NULL,
        timestamp_ms TEXT NOT NULL, source TEXT NOT NULL, level INTEGER NOT NULL,
        type TEXT NOT NULL, references_json TEXT NOT NULL, data_json TEXT NOT NULL,
        command_id TEXT, state TEXT, result_json TEXT, protocol_version INTEGER, exit_code INTEGER
    )`);
    database.close();
    await appendEvent(directory, file, event(1, "client", "user_message",
        { content: "first", model_id: "model" }));
    await materializeNormalizedHistory(directory, file);
    await insertEventAfter(directory, file, 1n, event(2, "client", "user_message",
        { content: "second", model_id: "model" }));
    const db = new DatabaseSync(join(directory, file));
    assert.ok(db.prepare("PRAGMA table_info(events)").all()
        .some(column => column.name === "normalized_json"));
    assert.deepEqual(db.prepare("SELECT json_extract(normalized_json, '$.message.content') AS content FROM events ORDER BY row_position")
        .all().map(row => row.content), ["first", "second"]);
    db.close();
});

test("the Lean-compatible rules turn two canonical tool calls into separate Responses items", () => {
    const canonical = [
        { role: "user", content: "request" },
        { role: "assistant", content: "thinking", tool_calls: [
            { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "write", arguments: "{}" } },
        ], reasoning_content: "private" },
        { role: "tool", tool_call_id: "c1", content: "done" },
        { role: "tool", tool_call_id: "c2", content: "saved" },
    ];
    const responses = convertCanonicalHistory(canonical,
        historyRuleForUrl("https://api.openai.com/v1/responses"));
    assert.deepEqual(responses.slice(2, 4).map(item => item.call_id), ["c1", "c2"]);
    assert.deepEqual(responses.slice(4).map(item => item.call_id), ["c1", "c2"]);
    const deepseek = convertCanonicalHistory(canonical,
        historyRuleForUrl("https://api.deepseek.com/chat/completions"));
    assert.equal(deepseek[1].reasoning_content, "private");
    const openai = convertCanonicalHistory(canonical,
        historyRuleForUrl("https://api.openai.com/v1/chat/completions"));
    assert.equal("reasoning_content" in openai[1], false);
    assert.throws(() => historyRuleForUrl("https://unlisted.example/v1/responses"), /exactly one protocol/);
    assert.throws(() => convertCanonicalHistory([{ role: "tool", content: "missing id" }],
        historyRuleForUrl("https://api.openai.com/v1/responses")), /Required history field/);
});

test("thinking can be optional and disabled without mutating persisted canonical JSON", async t => {
    const { directory, file } = await fixture(t);
    await appendEvent(directory, file, event(1, "client", "user_message",
        { content: "old question", model_id: "deepseek-flash" }));
    await appendEvent(directory, file, event(2, "provider", "reasoning_snapshot",
        { phase: "request", reasoning_content: "private thinking" }, "request-1"));
    await appendEvent(directory, file, event(3, "provider", "content_snapshot",
        { phase: "request", content: "final answer" }, "request-1"));
    await appendEvent(directory, file, event(4, "client", "user_message",
        { content: "current question", model_id: "deepseek-flash" }));
    await materializeNormalizedHistory(directory, file);
    const canonical = await readNormalizedHistory(directory, file);
    assert.equal(canonical.messages[1].reasoning_content, "private thinking");
    const endpoint = "https://api.deepseek.com/chat/completions";
    const included = await readProtocolHistory(directory, file, endpoint);
    assert.equal(included.messages[1].reasoning_content, "private thinking");
    const excluded = await readProtocolHistory(directory, file, endpoint, undefined, false);
    assert.equal("reasoning_content" in excluded.messages[1], false);
    assert.deepEqual(await readNormalizedHistory(directory, file), canonical);
});

test("native Responses completed message and tool calls survive raw and normalized columns without duplication", async t => {
    const { directory, file } = await fixture(t);
    const saved = [
        event(1, "client", "user_message", { content: "run tools", model_id: "model" }),
        event(2, "provider", "content_snapshot",
            { phase: "request", content: "checking" }, "provider-1"),
    ];
    const first = {
        type: "response.output_item.done", output_index: 1,
        item: { id: "fc_1", type: "function_call", call_id: "call_a",
            name: "read", arguments: "{\"path\":\"x\"}", status: "completed" },
    };
    const second = {
        type: "response.output_item.done", output_index: 2,
        item: { id: "fc_2", type: "function_call", call_id: "call_b",
            name: "write", arguments: "{}", status: "completed" },
    };
    const message = {
        type: "response.output_item.done", output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "checking", annotations: [] }] },
    };
    saved.push(
        event(3, "provider", "protocol_snapshot", message, "provider-1"),
        event(4, "provider", "protocol_snapshot", first, "provider-1"),
        event(5, "sessions", "tool_snapshot", { tool_index: 0, turn_id: 1, ready: true,
            tool_call: { id: "call_a", type: "function",
                function: { name: "read", arguments: "{\"path\":\"x\"}" } } }),
        event(6, "provider", "protocol_snapshot", second, "provider-1"),
        event(7, "sessions", "tool_snapshot", { tool_index: 1, turn_id: 1, ready: true,
            tool_call: { id: "call_b", type: "function", function: { name: "write", arguments: "{}" } } }),
        event(8, "sessions", "tool_result", { call_id: "call_a",
            result: { role: "tool", tool_call_id: "call_a", content: "ok" } }),
        event(9, "sessions", "tool_result", { call_id: "call_b",
            result: { role: "tool", tool_call_id: "call_b", content: "saved" } }),
        event(10, "client", "user_message", { content: "next", model_id: "model" }),
    );
    for (const raw of saved) await appendEvent(directory, file, raw);
    assert.equal((await materializeNormalizedHistory(directory, file)).message_count, 4);
    const db = new DatabaseSync(join(directory, file));
    const paired = db.prepare("SELECT data_json,normalized_json FROM events WHERE type = 'protocol_snapshot' ORDER BY row_position").all();
    assert.equal(paired.length, 3);
    assert.deepEqual(JSON.parse(paired[0].data_json), message,
        "The original Responses object must be stored without changing its schema");
    assert.deepEqual(JSON.parse(paired[1].data_json), first);
    assert.equal(JSON.parse(paired[1].normalized_json).message.tool_calls[0].id, "call_a");
    db.close();

    const canonical = await readNormalizedHistory(directory, file);
    assert.deepEqual(canonical.messages.map(row => row.role),
        ["user", "assistant", "tool", "tool"]);
    assert.equal(canonical.messages[1].content, "checking");
    assert.deepEqual(canonical.messages[1].tool_calls.map(call => call.id), ["call_a", "call_b"]);
    const wire = await readProtocolHistory(directory, file, "https://nano-gpt.com/api/v1/responses");
    assert.deepEqual(wire.input.filter(item => item.type === "function_call")
        .map(item => item.call_id), ["call_a", "call_b"]);
});

test("native-only completed Responses output marks the previous user as answered", async t => {
    const { directory, file } = await fixture(t);
    const native = {
        type: "response.output_item.done", output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant",
            content: [{ type: "output_text", text: "native reply" }] },
    };
    await appendEvent(directory, file, event(1, "client", "user_message",
        { content: "first", model_id: "model" }));
    await appendEvent(directory, file, event(2, "provider", "protocol_snapshot",
        native, "provider-stream"));
    assert.equal(await getSessionCurrent(directory, file), null,
        "A complete vendor snapshot must close the pending user even without a Session content_snapshot");
    await appendEvent(directory, file, event(3, "client", "user_message",
        { content: "second", model_id: "model" }));
    assert.deepEqual(await readNormalizedHistory(directory, file), {
        messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "native reply" },
        ],
    });
    assert.deepEqual((await getSessionCurrent(directory, file)).messages,
        [{ role: "user", content: "second" }]);
});

test("Responses tool indices restart each request without losing earlier call IDs", async t => {
    const { directory, file } = await fixture(t);
    const nativeCall = (sequence, stream, index, callId, name) => ({
        event: event(sequence, "provider", "protocol_snapshot", {
            type: "response.output_item.done", output_index: index,
            item: { type: "function_call", call_id: callId,
                name, arguments: "{}", status: "completed" },
        }, stream),
    }).event;
    const result = (sequence, callId) => event(sequence, "sessions", "tool_result", {
        call_id: callId,
        result: { role: "tool", tool_call_id: callId, content: "ok" },
    });
    const rows = [
        event(1, "host_cli", "user_message", { model_id: "model", content: "old task" }),
        nativeCall(2, "provider-0", 0, "call_a", "glob"),
        nativeCall(3, "provider-0", 1, "call_b", "Shell"),
        result(4, "call_a"),
        result(5, "call_b"),
        nativeCall(6, "provider-1", 0, "call_c", "Shell"),
        result(7, "call_c"),
        event(8, "provider", "content_snapshot", { phase: "request", content: "done" }, "provider-2"),
        event(9, "host_cli", "user_message", { model_id: "model", content: "new task" }),
    ];
    for (const row of rows) await appendEvent(directory, file, row);
    const canonical = await readNormalizedHistory(directory, file);
    assert.deepEqual(canonical.messages.map(row => row.role), [
        "user", "assistant", "tool", "tool", "assistant", "tool", "assistant",
    ]);
    assert.deepEqual(canonical.messages[1].tool_calls.map(call => call.id), ["call_a", "call_b"]);
    assert.deepEqual(canonical.messages[4].tool_calls.map(call => call.id), ["call_c"]);
    const input = (await readProtocolHistory(directory, file,
        "https://nano-gpt.com/api/v1/responses")).input;
    const known = new Set();
    const outputIds = [];
    for (const item of input) {
        if (item.type === "function_call") known.add(item.call_id);
        if (item.type === "function_call_output") {
            assert.ok(known.has(item.call_id), `orphan function_call_output: ${item.call_id}`);
            outputIds.push(item.call_id);
        }
    }
    assert.deepEqual(outputIds, ["call_a", "call_b", "call_c"]);
});

test("a dangling Responses output fails locally before sending a provider request", () => {
    assert.throws(() => assertLinkedFunctionOutputs([
        { type: "function_call", call_id: "call_b", name: "Shell", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a", output: "orphan" },
    ]), /Orphan function_call_output.*call_a/);
    assert.throws(() => assertLinkedFunctionOutputs([
        { role: "assistant", tool_calls: [{ id: "call_b", type: "function" }] },
        { role: "tool", tool_call_id: "call_a", content: "orphan" },
    ]), /Orphan tool result.*call_a/);
});

test("Codex completed output survives DB -> DSL replay with optional opaque reasoning and phase", async t => {
    const { directory, file } = await fixture(t);
    const items = [
        { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "opaque" },
        { id: "msg_1", type: "message", role: "assistant", phase: "commentary",
            content: [{ type: "output_text", text: "Inspecting the code." }] },
        { id: "fc_1", type: "function_call", call_id: "call_a", name: "read", arguments: "{}" },
        { id: "fc_2", type: "function_call", call_id: "call_b", name: "grep", arguments: "{}" },
    ];
    const calls = items.slice(2);
    const rows = [
        event(1, "client", "user_message", { content: "inspect", model_id: "codex/gpt-6.1-sol" }),
        event(2, "sessions_v2", "request_start", { turn_id: 1 }),
        event(3, "provider", "content_snapshot", { phase: "request", content: "Inspecting the code." }, "provider-0"),
        ...calls.map((item, index) => event(4 + index, "sessions_v2", "tool_snapshot", {
            turn_id: 1, tool_index: index, tool_call: { id: item.call_id, type: "function",
                function: { name: item.name, arguments: item.arguments } },
        })),
        event(6, "provider", "data", { phase: "request", raw: JSON.stringify({
            type: "response.completed", response: { status: "completed", output: items },
        }) }, "provider-0"),
        ...calls.map((item, index) => event(7 + index, "sessions_v2", "tool_result", {
            call_id: item.call_id,
            result: { role: "tool", tool_call_id: item.call_id, content: "ok" },
        })),
        event(9, "client", "user_message", { content: "next", model_id: "codex/gpt-6.1-sol" }),
    ];
    for (const row of rows) await appendEvent(directory, file, row);
    await materializeNormalizedHistory(directory, file);
    const canonical = await readNormalizedHistory(directory, file);
    assert.deepEqual(canonical.messages.map(m => m.role),
        ["user", "assistant", "assistant", "assistant", "assistant", "tool", "tool"]);
    assert.equal(canonical.messages[1].response_item.encrypted_content, "opaque");
    assert.equal(canonical.messages[2].phase, "commentary");
    assert.deepEqual(canonical.messages.slice(3, 5).map(m => m.tool_calls[0].id),
        ["call_a", "call_b"]);
    const endpoint = "http://127.0.0.1:20128/v1/responses";
    const wire = (await readProtocolHistory(directory, file, endpoint)).input;
    assert.deepEqual(wire.slice(1, 5), items);
    assert.deepEqual(wire.slice(5).map(m => m.call_id), ["call_a", "call_b"]);
    const withoutReasoning = (await readProtocolHistory(directory, file, endpoint, undefined, false)).input;
    assert.deepEqual(withoutReasoning.slice(1, 4), items.slice(1));
    assert.deepEqual((await readProtocolHistory(directory, file,
        "https://nano-gpt.com/api/v1/responses")).input.map(m => m.type),
        [undefined, undefined, "function_call", "function_call",
            "function_call_output", "function_call_output"]);
});
