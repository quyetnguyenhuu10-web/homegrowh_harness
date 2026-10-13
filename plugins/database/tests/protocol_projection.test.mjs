import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PluginRegistry } from "@hh/plugin-loader";

import {
    appendEvent, appendEventsBatch, getSessionCurrent, readAllEvents, readMessageBody,
} from "../dist/store.js";
import {
    loadDatabaseProjection, projectEvent,
} from "../dist/protocol_projection.js";

const defaultRuleFile = fileURLToPath(new URL(
    "../../../lib/model_protocol/src/database/event_projection.json", import.meta.url,
));

function event(sequence, source, type, data, stream = null) {
    return {
        kind: "event", sequence: BigInt(sequence), timestamp_ms: BigInt(sequence),
        source, level: 2, type,
        references: stream === null ? [] : [{ type: "stream_id", value: stream }],
        data,
    };
}

async function rulesFixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "hh-db-protocol-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const rules = JSON.parse(await readFile(defaultRuleFile, "utf8"));
    const registryPath = join(directory, "registry.json");
    const rulePath = join(directory, "events.json");
    await writeFile(registryPath, JSON.stringify({ database_events: "./events.json" }));
    const save = () => writeFile(rulePath, JSON.stringify(rules));
    await save();
    return { directory, registryPath, rulePath, rules, save };
}

test("the same DB projection executable follows changed JSON selectors", async t => {
    const fixture = await rulesFixture(t);
    const { directory, registryPath, rules, save } = fixture;
    const filename = "generic.db";
    rules.events.content.value = [["data", "payload", "text"]];
    await save();

    await appendEvent(directory, filename,
        event(1, "client", "user_message", { content: "first", model_id: "unlisted-model" }),
        registryPath);
    const customSnapshot = event(2, "provider", "content_snapshot", {
        phase: "request", payload: { text: "new protocol output" },
    }, "provider-1");
    await assert.rejects(appendEvent(directory, filename, customSnapshot),
        { source: "database", operation: "persist_event", type: "validation_error" });
    await appendEvent(directory, filename, customSnapshot, registryPath);
    await appendEvent(directory, filename,
        event(3, "client", "user_message", { content: "second", model_id: "other-model" }),
        registryPath);

    assert.deepEqual(await readMessageBody(directory, filename, registryPath), {
        messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "new protocol output" },
        ],
    });
    assert.deepEqual(await getSessionCurrent(directory, filename, registryPath), {
        model_id: "other-model", messages: [{ role: "user", content: "second" }],
    });
    assert.equal((await readAllEvents(directory, filename)).length, 3,
        "Rejected insertion must never change the durable event log");

    // Only the JSON changes; no TypeScript recompilation or database migration.
    rules.events.content.value = [["data", "payload", "different"]];
    await save();
    assert.deepEqual(await readMessageBody(directory, filename, registryPath), {
        messages: [{ role: "user", content: "first" }],
    });
    rules.events.content.value = [["data", "payload", "text"]];
    await save();
    assert.equal((await readMessageBody(directory, filename, registryPath)).messages[1].content,
        "new protocol output");
});

test("Responses SSE deltas are rejected atomically while terminal metadata remains appendable", async t => {
    const fixture = await rulesFixture(t);
    const { directory, registryPath } = fixture;
    const filename = "responses.db";
    for (const type of [
        "response.output_text.delta", "response.reasoning_summary_text.delta",
        "response.function_call_arguments.delta", "response.output_item.done",
    ]) {
        await assert.rejects(appendEventsBatch(directory, filename, [
            event(1, "sessions", "context_usage", { used: 12 }),
            event(2, "provider", "data", {
                phase: "request", raw: JSON.stringify({ type, delta: "incomplete" }),
            }, "provider-stream"),
        ], registryPath), {
            source: "database", operation: "persist_event", type: "validation_error",
        });
        assert.deepEqual(await readAllEvents(directory, filename), [], "Delta rejection must roll back the entire batch");
    }
    await appendEvent(directory, filename, event(3, "provider", "data", {
        phase: "request",
        raw: JSON.stringify({ type: "response.completed", response: { usage: { total_tokens: 12 } } }),
    }), registryPath);
    assert.equal((await readAllEvents(directory, filename)).length, 1);
});

test("invalid, missing and ambiguous rules fail explicitly", async t => {
    const fixture = await rulesFixture(t);
    const { directory, registryPath, rules, save } = fixture;
    assert.throws(() => loadDatabaseProjection(join(directory, "missing.json")),
        { source: "database", operation: "read_protocol", type: "configuration_error" });

    rules.events.reasoning.match = rules.events.content.match;
    await save();
    const protocol = loadDatabaseProjection(registryPath);
    assert.throws(() => projectEvent(event(1, "provider", "content_snapshot",
        { phase: "request", content: "answer" }), protocol.events), {
        source: "database", operation: "read_protocol", type: "configuration_error",
    });

    rules.events.reasoning.match = [{ path: [null], equals: "nope" }];
    await save();
    assert.throws(() => loadDatabaseProjection(registryPath),
        { source: "database", operation: "read_protocol", type: "configuration_error" });
});

test("SQL pending-user detection and plugin APIs both follow an alternate event protocol", async t => {
    const { directory, registryPath, rules, save } = await rulesFixture(t);
    rules.events.content.match[1].equals = "answer_snapshot";
    rules.events.content.value = [["data", "text"]];
    await save();

    const manifest = fileURLToPath(new URL("../plugin.json", import.meta.url));
    const loaded = await new PluginRegistry().load(manifest);
    assert.equal(loaded.error, null);
    const plugin = loaded.value;
    const api = name => {
        const item = plugin.apis.find(candidate => candidate.name === name);
        assert.ok(item);
        return item;
    };
    const invoke = async (name, input) => {
        const result = await api(name).invoke(input);
        assert.equal(result.error, null);
        assert.equal(result.value.error, null);
        return result.value.value;
    };
    const filename = "generic-event-types.db";
    const location = { directory, file: filename, protocol_registry_path: registryPath };
    await invoke("append", {
        ...location, event: event(1, "client", "user_message",
            { content: "old", model_id: "providerless-v2" }),
    });
    const renamed = event(2, "provider", "answer_snapshot",
        { phase: "request", text: "answer supplied by new protocol" }, "new-protocol-stream");
    await invoke("append", { ...location, event: renamed });
    assert.equal(await invoke("get_session_current", location), null,
        "A newly configured answer snapshot must mark the user as answered");

    await invoke("append", {
        ...location, event: event(3, "client", "user_message",
            { content: "new", model_id: "providerless-v2" }),
    });
    assert.deepEqual(await invoke("read_message_body", location), {
        messages: [
            { role: "user", content: "old" },
            { role: "assistant", content: "answer supplied by new protocol" },
        ],
    });
    assert.deepEqual(await invoke("get_session_current", location), {
        model_id: "providerless-v2", messages: [{ role: "user", content: "new" }],
    });
});
