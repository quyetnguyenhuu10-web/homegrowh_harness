import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { runMultiTurnTrace } from "./multi_turn_provider_trace.mjs";

test("3 HTTP requests through Codex Gateway replay tool calls, reasoning and conversation ID", async () => {
  const path = join(tmpdir(), `codex-provider-test-${randomUUID()}.jsonl`);
  try {
    const result = await runMultiTurnTrace({ out: path, emit: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.upstream_requests, 3);
    assert.deepEqual(result.results, [385, "385", "397"]);
    const lines = (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(lines.length, 6, "Each upstream request must have a matching provider reply");
    const requests = lines.filter(line => line.direction === "gateway_to_provider");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map(item => item.stage),
      ["turn_1_tool_call", "turn_1_tool_result", "turn_2_follow_up"]);
    assert.ok(requests.every(item => item.headers.Authorization === "[REDACTED]"));
    assert.ok(requests.every(item => item.headers["ChatGPT-Account-ID"] === "[REDACTED]"));
    assert.ok(requests.every(item => item.headers["session-id"] === result.conversation_id));
    const second = JSON.parse(requests[1].raw_body);
    const third = JSON.parse(requests[2].raw_body);
    for (const body of [second, third]) {
      assert.ok(body.input.some(item => item.id === "rs_mock_1"
        && item.encrypted_content === "MOCK_ENCRYPTED_REASONING_1"));
      assert.ok(body.input.some(item => item.id === "fc_mock_1"
        && item.call_id === "call_trace_sum"));
      assert.ok(body.input.some(item => item.type === "function_call_output"
        && item.call_id === "call_trace_sum"));
    }
    assert.ok(third.input.some(item => item.type === "message" && item.phase === "final"));
    assert.ok(third.input.some(item => item.role === "user"
      && JSON.stringify(item.content).includes("cộng thêm 12")));
  } finally {
    await rm(path, { force: true });
  }
});
