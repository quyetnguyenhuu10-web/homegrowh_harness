import test from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../dist/backend/plugin.public.mjs";

const KEY = "test-key-0123456789abcdef0123456789abcdef";

test("Codex HTTP contract binds one conversation ID across Sends and tool loops", async () => {
  const upstream = [];
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: {
      load: async () => null,
      status: () => ({ connected: true }),
      access: async () => ({ token: "test-token", accountId: "test-account" }),
    },
    fetchImpl: async (_url, options) => {
      upstream.push({ headers: options.headers, body: JSON.parse(options.body) });
      return new Response('data: {"type":"response.completed"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const { endpoint } = await gateway.start();
  const send = async (conversation, input, promptCacheKey, viaUrl = false) => {
    const response = await fetch(viaUrl
      ? endpoint + "?hh_conversation_id=" + encodeURIComponent(conversation)
      : endpoint, {
      method: "POST",
      headers: { Authorization: KEY, "Content-Type": "application/json",
        ...(viaUrl ? {} : { "X-HH-Conversation-Id": conversation }) },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", input,
        ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }) }),
    });
    return { status: response.status, body: await response.text() };
  };
  try {
    assert.equal((await send("conversation_A", "Send 1", undefined, true)).status, 200);
    assert.equal((await send("conversation_A", [
      { role: "user", content: "Send 1" },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ])).status, 200);
    assert.equal((await send("conversation_A", "Send 2", "conversation_A", true)).status, 200);
    assert.equal((await send("conversation_B", "Send 1", undefined, true)).status, 200);
    assert.deepEqual(upstream.map(x => x.headers["session-id"]),
      ["conversation_A", "conversation_A", "conversation_A", "conversation_B"]);
    assert.deepEqual(upstream.map(x => x.headers["thread-id"]),
      ["conversation_A", "conversation_A", "conversation_A", "conversation_B"]);
    assert.ok(upstream.every(x => x.headers.session_id === undefined && x.headers.thread_id === undefined),
      "upstream affinity must use the official hyphenated names, not underscore aliases");
    assert.deepEqual(upstream.map(x => x.headers["x-client-request-id"]),
      ["conversation_A", "conversation_A", "conversation_A", "conversation_B"]);
    assert.deepEqual(upstream.map(x => x.body.prompt_cache_key),
      ["conversation_A", "conversation_A", "conversation_A", "conversation_B"]);
    assert.equal(upstream[0].body.input[0].id, upstream[1].body.input[0].id,
      "the generated tool prefix keeps the same UUIDv5 ID across Sends");
    assert.notEqual(upstream[0].body.input[0].id, upstream[3].body.input[0].id);

    const conflict = await send("conversation_A", "Wrong identity", "conversation_B");
    assert.equal(conflict.status, 400);
    assert.match(conflict.body, /conflicts with prompt_cache_key/);
    const invalid = await send("invalid/id", "Invalid ID");
    assert.equal(invalid.status, 400);
    assert.match(invalid.body, /Invalid X-HH-Conversation-Id/);
    assert.equal(upstream.length, 4, "invalid requests must not reach upstream");
    const absent = async () => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "No identity" }),
      });
      assert.equal(response.status, 200);
      await response.text();
    };
    await absent();
    await absent();
    assert.notEqual(upstream[4].headers["session-id"], upstream[5].headers["session-id"]);
    assert.equal(upstream[4].body.prompt_cache_key, undefined);
    assert.equal(upstream[5].body.prompt_cache_key, undefined);
  } finally { await gateway.stop(); }
});
