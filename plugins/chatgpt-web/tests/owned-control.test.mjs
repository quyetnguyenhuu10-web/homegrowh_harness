import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnedWebControl } from "../src/owned-control.mjs";
import { CosConversations } from "../src/cos-conversations.mjs";
import { createCosGateway, CosResponses, COS_NATIVE_MODEL } from "../src/cos-responses.mjs";
import { createOwnedMcpHttp } from "../src/owned-mcp-http.mjs";

const token = "x".repeat(45);
const key = "y".repeat(45);
test("owned Control rejects a completed assistant snapshot from another ChatGPT conversation", async () =>
  temporary(async dir => {
    const control = new OwnedWebControl({ port: 0, token, path: join(dir, "route-fence.json") });
    const owner = randomUUID(), chatA = randomUUID(), chatB = randomUUID();
    const { input } = await control.sendInput({ text: "Work on the new request" });
    await control.claim({ inputId: input.id, owner });
    await control.authorize({ inputId: input.id, owner });
    await control.acknowledge({ inputId: input.id, owner, messageId: randomUUID(),
      conversationId: chatA, url: `https://chatgpt.com/c/${chatA}` });
    await assert.rejects(control.snapshot({ inputId: input.id, revision: 1,
      messageId: "late-old-reply", settled: true, text: "NSIS from other chat",
      url: `https://chatgpt.com/c/${chatB}` }), /different ChatGPT conversation/);
    const events = (await control.sessionEvents(input.sessionId)).events;
    assert.equal(events.filter(x => x.kind === "assistant_message").length, 0);
    await control.snapshot({ inputId: input.id, revision: 1,
      messageId: "right-reply", settled: true, text: "Result for new request",
      final: true, url: `https://chatgpt.com/c/${chatA}` });
    assert.equal((await control.sessionEvents(input.sessionId)).events
      .find(x => x.kind === "assistant_message")?.message?.text, "Result for new request");
  }));
test("Chrome companion auto-pairs on the default port without a pasted token or arbitrary web origin", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ port: 0, token,
    path: join(dir, "control.json") });
  const { endpoint } = await owned.start();
  const extensionOrigin = "chrome-extension://" + "a".repeat(32);
  try {
    const hello = await fetch(endpoint + "/v1/hello");
    assert.equal(hello.status, 200);
    const discovery = await hello.json();
    assert.equal(discovery.app, "homegrowh-web-bridge");
    assert.equal(discovery.autoPair, true);
    assert.equal(discovery.token, undefined);
    const page = await fetch(endpoint + "/v1/pair", { method: "POST",
      headers: { Origin: "https://chatgpt.com", "Content-Type": "application/json" }, body: "{}" });
    assert.equal(page.status, 403);
    const preflight = await fetch(endpoint + "/v1/pair", { method: "OPTIONS",
      headers: { Origin: extensionOrigin, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), extensionOrigin);
    const paired = await fetch(endpoint + "/v1/pair", { method: "POST",
      headers: { Origin: extensionOrigin, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(paired.status, 200);
    assert.equal((await paired.json()).token, token);
    const again = await fetch(endpoint + "/v1/pair", { method: "POST",
      headers: { Origin: extensionOrigin, "Content-Type": "application/json" }, body: "{}" });
    assert.equal((await again.json()).token, token);
    const status = async () => (await fetch(endpoint + "/v1/status", {
      headers: { Origin: extensionOrigin, Authorization: `Bearer ${token}` },
    })).json();
    assert.equal((await status()).browserSeenRecently, false);
    assert.equal((await fetch(endpoint + "/v1/next", {
      headers: { Origin: extensionOrigin, Authorization: `Bearer ${token}` },
    })).status, 200);
    assert.equal((await status()).browserSeenRecently, true);
    assert.equal((await fetch(endpoint + "/v1/status", {
      headers: { Origin: "https://chatgpt.com", Authorization: `Bearer ${token}` },
    })).status, 403);
  } finally { await owned.stop(); }
}));
async function temporary(run) {
  const dir = await mkdtemp(join(tmpdir(), "hh-owned-web-"));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test("owned browser keeps a CoS-style native Send fence across worker and backend restart", async () =>
  temporary(async dir => {
    const path = join(dir, "native-fence.json");
    const control = new OwnedWebControl({ token, port: 0, path });
    const id = randomUUID(), owner = randomUUID(), other = randomUUID();
    const { input } = await control.sendInput({ id, text: "Edit the next file" });
    assert.deepEqual((await control.nextTask()).task.purpose, "normal");
    await control.claim({ inputId: id, owner });
    assert.equal((await control.recover({ inputId: id, owner })).task.text, "Edit the next file");
    assert.deepEqual(await control.claim({ inputId: id, owner }),
      { accepted: true, duplicate: true, sessionId: input.sessionId });
    await assert.rejects(control.claim({ inputId: id, owner: other }), /owned by another/);
    await assert.rejects(control.authorize({ inputId: id, owner: other }), /not owned/);
    assert.equal((await control.authorize({ inputId: id, owner })).authorized, true);
    const restarted = new OwnedWebControl({ token, port: 0, path });
    assert.equal((await restarted.reconcile({ inputId: id, owner })).task.text, "Edit the next file");
    await assert.rejects(restarted.recover({ inputId: id, owner }), /not safe/);
    await assert.rejects(restarted.authorize({ inputId: id, owner }), /already dispatched/);
    await assert.rejects(restarted.fail({ inputId: id, message: "Browser reply lost" }), /Ambiguous native Send/);
    await assert.rejects(restarted.acknowledge({ inputId: id, owner, messageId: "" }), /message receipt/);
    await assert.rejects(restarted.acknowledge({ inputId: id, owner: other, messageId: "msg-1" }), /message receipt/);
    assert.deepEqual(await restarted.acknowledge({ inputId: id, owner, messageId: "msg-1",
      conversationId: "2026-10-22-chat" }), { accepted: true, sessionId: input.sessionId });
    assert.equal((await restarted.sessionEvents(input.sessionId)).events[0].messageId, "msg-1");
    assert.equal((await restarted.inputs()).inputs[0].sendCheckpoint, "sent");
    assert.equal((await restarted.reconcile({ inputId: id, owner }).catch(e => e.status)), 409);
  }));

test("pre-click recovery rotates the native owner and fences off a delayed old authorize", async () =>
  temporary(async dir => {
    const file = join(dir, "preclick-rotated.json");
    const control = new OwnedWebControl({ token, port: 0, path: file });
    const task = (await control.sendInput({ text: "One CoS prompt" })).input;
    const oldOwner = randomUUID(), newOwner = randomUUID();
    await control.claim({ inputId: task.id, owner: oldOwner });
    const reattached = new OwnedWebControl({ token, port: 0, path: file });
    const recovered = await reattached.recover({
      inputId: task.id, owner: oldOwner, nextOwner: newOwner,
    });
    assert.equal(recovered.task.id, task.id);
    assert.equal(recovered.task.text, "One CoS prompt");
    await assert.rejects(reattached.authorize({ inputId: task.id, owner: oldOwner }),
      /not owned|already dispatched/);
    await assert.rejects(reattached.claim({ inputId: task.id, owner: oldOwner }),
      /owned by another/);
    assert.equal((await reattached.claim({ inputId: task.id, owner: newOwner })).duplicate, true);
    assert.equal((await reattached.authorize({ inputId: task.id, owner: newOwner })).authorized, true);
    await assert.rejects(reattached.recover({
      inputId: task.id, owner: newOwner, nextOwner: randomUUID(),
    }), /not safe/);
  }));

test("legacy ownerless claimed delivery is released as ambiguous error, never auto-sent", async () =>
  temporary(async dir => {
    const file = join(dir, "old-claim.json");
    const old = new OwnedWebControl({ token, port: 0, path: file });
    const input = (await old.sendInput({ text: "Possibly clicked in old Chrome" })).input;
    await old.claim({ inputId: input.id });
    const updated = new OwnedWebControl({ token, port: 0, path: file });
    const { inputs } = await updated.inputs();
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].state, "failed");
    assert.match(inputs[0].error, /Unresolved legacy browser Send/);
    assert.equal((await updated.nextTask()).task, null,
      "ambiguous old delivery must not be silently resubmitted");
    const after = new OwnedWebControl({ token, port: 0, path: file });
    assert.equal((await after.inputs()).inputs[0].state, "failed",
      "legacy migration must persist across repeated backend restarts");
  }));

test("Control HTTP route authorizes native Send exactly once and requires its real receipt", async () =>
  temporary(async dir => {
    const owned = new OwnedWebControl({ port: 0, token, path: join(dir, "http-fence.json") });
    const { endpoint } = await owned.start();
    const owner = randomUUID();
    const { input } = await owned.sendInput({ text: "One browser send" });
    const request = async (path, body) => {
      const response = await fetch(endpoint + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      const protocol = await fetch(endpoint + '/v1/hello');
      const hello = await protocol.json();
      assert.equal(hello.sendProtocol, 2);
      const sendProtocol = await fetch(endpoint + "/v1/send-protocol",
        { headers: { Authorization: `Bearer ${token}` } });
      assert.equal((await sendProtocol.json()).sendProtocol, 2);
      assert.equal((await request("/v1/claim", { inputId: input.id, owner })).status, 200);
      assert.equal((await request("/v1/authorize", { inputId: input.id, owner })).body.authorized, true);
      assert.equal((await request("/v1/authorize", { inputId: input.id, owner })).status, 409);
      assert.equal((await request("/v1/recover", { inputId: input.id, owner })).status, 409);
      assert.equal((await request("/v1/reconcile", { inputId: input.id, owner })).status, 200);
      assert.equal((await request("/v1/receipt", {
        inputId: input.id, owner: randomUUID(), messageId: "native-123",
      })).status, 409);
      assert.equal((await request("/v1/receipt", {
        inputId: input.id, owner, messageId: "native-123",
      })).status, 200);
      assert.equal((await request("/v1/receipt", {
        inputId: input.id, owner, messageId: "native-123",
      })).body.accepted, true);
      assert.equal((await request("/v1/receipt", {
        inputId: input.id, owner: randomUUID(), messageId: "forged-native-id",
      })).status, 409);
      assert.equal((await owned.sessionEvents(input.sessionId)).events[0].messageId, "native-123");
    } finally { await owned.stop(); }
  }));

test("RESUME marker cannot start another browser destination when one is already queued", async () =>
  temporary(async dir => {
    const control = new OwnedWebControl({ token, port: 0, path: join(dir, "resume-guard.json") });
    const { resumePrefix } = await import("../src/owned-continuation.mjs");
    const marker = "R".repeat(24);
    assert.equal((await control.resumeStatus(marker)).state, "missing");
    const input = await control.sendInput({ purpose: "resume", markerToken: marker,
      text: resumePrefix(marker) + "Continue the same task" });
    assert.equal((await control.resumeStatus(marker)).state, "queued");
    const responses = new CosResponses({ cos: control, pollMs: 0 });
    await assert.rejects(responses.complete({ input: [{ role: "user", content: "Continue" }] },
      undefined, { nativeMcp: true, resumeToken: marker, summary: "Source brief" }),
    /RESUME already exists/);
    assert.equal((await control.nextTask()).task.id, input.input.id);
    assert.equal((await control.inputs()).inputs.length, 1,
      "retry must not create a second destination task");
  }));

test("the durable conversation URL accepts ordinary and project chats but never a share or generic page", async () =>
  temporary(async dir => {
    const owned = new OwnedWebControl({ token, port: 0, path: join(dir, "page-route.json") });
    const first = (await owned.sendInput({ text: "Project chat message" })).input;
    await owned.claim({ inputId: first.id });
    await owned.acknowledge({ inputId: first.id,
      url: "https://chatgpt.com/g/project-slug/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    assert.match((await owned.session(first.sessionId)).session.pageUrl, /\/g\/project-slug\/c\//);
    await owned.snapshot({ inputId: first.id, revision: 1, text: "First reply", final: true });
    const next = (await owned.sendInput({ text: "Next prompt in project", sessionId: first.sessionId })).input;
    await owned.claim({ inputId: next.id });
    await owned.acknowledge({ inputId: next.id, url: "https://chatgpt.com/share/c/ffffffff-1111-2222-3333-444444444444" });
    assert.match((await owned.session(first.sessionId)).session.pageUrl,
      /\/g\/project-slug\/c\//, "a share URL must not replace the writable session route");
  }));

test("failed HANDOFF can be retired only before dispatch, never after a possible native click", async () =>
  temporary(async dir => {
    const continuation = new CosConversations({ path: join(dir, "handoff-routing.json") });
    const browser = new OwnedWebControl({ token, port: 0,
      path: join(dir, "handoff-control.json") });
    const sid = "2026-10-22-source", route = "one-harness-session";
    await continuation.set(route, sid);
    const first = await continuation.beginCompaction(route, sid);
    const before = (await browser.sendInput({ purpose: "handoff", markerToken: first,
      text: (await import("../src/owned-continuation.mjs")).handoffPrompt(first, "Compact now") })).input;
    const owner = randomUUID();
    await browser.claim({ inputId: before.id, owner });
    assert.equal((await browser.cancelUnsentHandoff(first)).cancelled, true);
    await continuation.abortHandoff(route, sid, first);
    assert.equal((await continuation.getState(route)).handoffToken, undefined);
    assert.equal((await browser.inputs()).inputs[0].state, "failed");
    const second = await continuation.beginCompaction(route, sid);
    const next = (await browser.sendInput({ purpose: "handoff", markerToken: second,
      text: (await import("../src/owned-continuation.mjs")).handoffPrompt(second, "Compact now") })).input;
    await browser.claim({ inputId: next.id, owner: randomUUID() });
    const claimed = (await browser.inputs()).inputs.find(item => item.id === next.id);
    const actualOwner = browser.tasks.get(next.id).sendOwner;
    await browser.authorize({ inputId: next.id, owner: actualOwner });
    assert.equal((await browser.cancelUnsentHandoff(second)).cancelled, false);
    assert.equal((await continuation.getState(route)).handoffToken, second);
    assert.equal(claimed.sendCheckpoint, "attempted-unresolved");
    await assert.rejects(browser.fail({ inputId: next.id, message: "timeout" }), /Ambiguous native Send/);
  }));

test("browser handoff and resume prompts require exact owned markers and preserve purpose in queue", async () =>
  temporary(async dir => {
    const { handoffPrompt, resumePrefix } = await import("../src/owned-continuation.mjs");
    const tokenValue = "B".repeat(24);
    const control = new OwnedWebControl({ token, port: 0, path: join(dir, "continuation.json") });
    await assert.rejects(control.sendInput({ purpose: "handoff", text: "Unmarked compact",
      markerToken: tokenValue }), /marker/);
    const source = (await control.sendInput({ purpose: "handoff", markerToken: tokenValue,
      text: handoffPrompt(tokenValue, "Write a concise summary") })).input;
    const queuedSource = (await control.nextTask()).task;
    assert.equal(queuedSource.purpose, "handoff");
    assert.equal(queuedSource.markerToken, tokenValue);
    await control.claim({ inputId: source.id });
    await control.acknowledge({ inputId: source.id });
    await control.snapshot({ inputId: source.id, revision: 1, text: "Summary", final: true });
    const target = (await control.sendInput({ purpose: "resume", markerToken: tokenValue,
      text: resumePrefix(tokenValue) + "Continue from summary" })).input;
    assert.equal((await control.nextTask()).task.purpose, "resume");
    assert.equal((await control.nextTask()).task.id, target.id);
    await assert.rejects(control.sendInput({ purpose: "resume", markerToken: tokenValue,
      text: "wrong prefix" }), /marker/);
  }));

test("owned Responses compacts chat A using a marked HANDOFF and resumes chat B once with the same token", async () =>
  temporary(async dir => {
    const conversations = new CosConversations({ path: join(dir, "routing.json") });
    const messages = [], events = new Map(), inputs = new Map();
    let n = 0;
    const browser = {
      async transportStatus() { return { deliveryReady: true }; },
      async sendInput(input) {
        const id = randomUUID(), sid = input.sessionId ?? (messages.length === 0 ? "2026-chat-a" : "2026-chat-b");
        const turnId = `assistant-${++n}`, answer = input.purpose === "handoff"
          ? "Checkpoint: the edit tool must be batched." : `Assistant answer ${n}`;
        messages.push({ ...input, session: sid, id });
        const list = events.get(sid) ?? [];
        const from = list.length;
        list.push(
          { position: from, kind: "user_message", inputId: id,
            turnId: `user-${n}`, message: { text: input.text } },
          { position: from + 1, kind: "turn_start", turnId },
          { position: from + 2, kind: "assistant_message", turnId,
            messageId: `answer-${n}`, final: true, message: { text: answer, truncated: false } },
          { position: from + 3, kind: "turn_end", turnId },
        );
        events.set(sid, list);
        inputs.set(id, sid);
        return { input: { id } };
      },
      async inputs() {
        return { inputs: [...inputs].map(([id, sid]) => ({
          id, state: "sent", delivery: "sent", deliveredSessionId: sid,
        })) };
      },
      async sessionEvents(sid, { from = 0, limit = 100 } = {}) {
        const list = (events.get(sid) ?? []).filter(evt => evt.position >= from).slice(0, limit);
        return { events: list, total: (events.get(sid) ?? []).length };
      },
    };
    const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
      ownedBrowser: true, cos: new CosResponses({ cos: browser, pollMs: 0, sleep: async () => {} }),
      conversationStore: conversations });
    const { endpoint } = await gateway.start();
    const send = async (content, extra = {}) => {
      const response = await fetch(endpoint + "?hh_conversation_id=owned-continuation-test", {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true,
          input: [{ role: "user", content }], tools: [], ...extra }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      return body;
    };
    try {
      await send("First task");
      await send("Trigger Session V2 compaction", { hh_compaction: true });
      assert.equal(messages[1].session, "2026-chat-a");
      assert.equal(messages[1].purpose, "handoff");
      assert.match(messages[1].text, /^\[\[HH-HANDOFF:[A-Za-z0-9_-]{16,64}\]\]\n\n/);
      const tokenValue = messages[1].markerToken;
      assert.equal((await conversations.getState("owned-continuation-test")).pendingToken, tokenValue);
      await send("Resume the queued edits");
      assert.equal(messages[2].session, "2026-chat-b");
      assert.equal(messages[2].purpose, "resume");
      assert.equal(messages[2].markerToken, tokenValue);
      assert.ok(messages[2].text.startsWith(`[[HH-RESUME:${tokenValue}]]\n\n`));
      assert.match(messages[2].text, /Checkpoint: the edit tool must be batched/);
      assert.match(messages[2].text, /Resume the queued edits/);
      assert.deepEqual((await conversations.getState("owned-continuation-test")).segments,
        ["2026-chat-a", "2026-chat-b"]);
      assert.equal((await conversations.getState("owned-continuation-test")).pendingSummary, null);
      assert.equal(messages.length, 3, "handoff and resume must each generate exactly one native Send");
    } finally { await gateway.stop(); }
  }));

test("lost compaction Responses ACK reuses the completed HANDOFF without sending a second source prompt", async () =>
  temporary(async dir => {
    const owned = new OwnedWebControl({ token, port: 0, path: join(dir, "handoff-source.json") });
    const mapping = new CosConversations({ path: join(dir, "handoff-routing.json") });
    const source = (await owned.sendInput({ text: "Initial confirmed browser prompt" })).input;
    await owned.claim({ inputId: source.id });
    await owned.acknowledge({ inputId: source.id });
    await owned.snapshot({ inputId: source.id, revision: 1, text: "Initial reply", final: true });
    const route = "native-compaction-replay";
    await mapping.set(route, source.sessionId);
    const handoffToken = await mapping.beginCompaction(route, source.sessionId);
    const { handoffPrompt } = await import("../src/owned-continuation.mjs");
    const handoff = (await owned.sendInput({ sessionId: source.sessionId,
      purpose: "handoff", markerToken: handoffToken,
      text: handoffPrompt(handoffToken, "Summarize context") })).input;
    let sends = 0;
    const fake = { cos: owned, async complete(_request, _signal, opts) {
      sends++;
      assert.equal(opts.summary, "Finished source checkpoint");
      assert.equal(opts.resumeToken, handoffToken);
      await opts.onDelivered?.("2026-10-22-recovered-b");
      return { kind: "final", text: "Continued", usage: {
        input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    } };
    const gateway = createCosGateway({ port: 0, key, cos: fake,
      nativeMcp: true, ownedBrowser: true, conversationStore: mapping });
    const { endpoint } = await gateway.start();
    const send = async (body) => {
      const response = await fetch(endpoint + "?hh_conversation_id=" + route, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true, ...body }),
      });
      return { status: response.status, body: await response.text() };
    };
    try {
      const pending = await send({ hh_compaction: true,
        input: [{ role: "user", content: "Repeat compaction after socket loss" }], tools: [] });
      assert.equal(pending.status, 409, "unresolved HANDOFF must not be repeated");
      assert.equal(sends, 0);
      await owned.claim({ inputId: handoff.id });
      await owned.acknowledge({ inputId: handoff.id });
      await owned.snapshot({ inputId: handoff.id, revision: 1,
        text: "Finished source checkpoint", final: true });
      const restored = await new OwnedWebControl({ token, port: 0,
        path: join(dir, "handoff-source.json") }).handoffStatus(handoffToken);
      assert.equal(restored.state, "completed");
      assert.equal(restored.summary, "Finished source checkpoint");
      const retry = await send({ hh_compaction: true,
        input: [{ role: "user", content: "Repeat compaction after socket loss" }], tools: [] });
      assert.equal(retry.status, 200, retry.body);
      assert.match(retry.body, /Finished source checkpoint/);
      assert.equal(sends, 0, "a recovered source HANDOFF must not generate a new native Send");
      assert.equal((await mapping.getState(route)).pendingToken, handoffToken);
      const next = await send({ input: [{ role: "user", content: "Continue the task" }],
        tools: [], instructions: "Use the existing MCP tool authority" });
      assert.equal(next.status, 200, next.body);
      assert.equal(sends, 1);
      assert.deepEqual((await mapping.getState(route)).segments,
        [source.sessionId, "2026-10-22-recovered-b"]);
    } finally { await gateway.stop(); }
  }));

test("owned Control API authenticates, records full text, rejects out-of-order snapshots, and survives restart", async () => temporary(async dir => {
  const file = join(dir, "journal.json");
  const owned = new OwnedWebControl({ port: 0, token, path: file });
  const { endpoint } = await owned.start();
  const json = async (path, body, bearer = token) => {
    const res = await fetch(endpoint + path, { method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { code: res.status, body: await res.json() };
  };
  try {
    assert.equal((await json("/v1/health", undefined, "wrong-token")).code, 401);
    assert.equal((await json("/v1/health")).body.control, "homegrowh-owned");
    const text = "Xin chào 👨‍💻. ".repeat(500) + "END-FINAL-UNIQUE";
    const id = randomUUID();
    const created = await owned.sendInput({ text: "Hãy trả lời dài", id });
    const sid = created.input.sessionId;
    assert.equal((await json("/v1/next")).body.task.id, id);
    assert.equal((await owned.inputs()).inputs[0].delivery, "queued");
    await assert.rejects(owned.snapshot({ inputId: id, revision: 1, text }), /not acknowledged/);
    assert.equal((await json("/v1/claim", { inputId: id })).code, 200);
    assert.equal((await json("/v1/next")).body.task, null);
    assert.equal((await json("/v1/receipt", { inputId: id, url: "https://chatgpt.com/c/fake" })).code, 200);
    assert.equal((await json("/v1/next")).body.task, null);
    assert.equal((await json("/v1/snapshot", { inputId: id, revision: 1, text: "partial" })).code, 200);
    assert.equal((await json("/v1/snapshot", { inputId: id, revision: 2,
      text, sha256: "0".repeat(64) })).code, 422);
    assert.deepEqual(await owned.snapshot({ inputId: id, revision: 1, text: "partial" }),
      { accepted: true, duplicate: true,
        sha256: createHash("sha256").update("partial").digest("hex") });
    await assert.rejects(owned.snapshot({ inputId: id, revision: 1, text: "changed" }), /conflicting/);
    const verified = await owned.snapshot({ inputId: id, revision: 2, text,
      sha256: createHash("sha256").update(text).digest("hex"), final: true });
    assert.equal(verified.bytes, Buffer.byteLength(text));
    assert.equal(verified.sha256, createHash("sha256").update(text).digest("hex"));
    assert.equal((await owned.sessionEvents(sid, { from: 0 })).events.at(-2).message.text, text);
    const raw = await readFile(file, "utf8");
    assert.ok(raw.includes("END-FINAL-UNIQUE"));
    assert.equal((await owned.session(sid)).session.lastTurnOutcome, "completed");
    const afterRestart = new OwnedWebControl({ token, path: file, port: 0 });
    const page = await afterRestart.sessionEvents(sid, { from: 0 });
    assert.equal(page.events.at(-2).message.text, text);
    assert.equal(page.events.filter(x => x.kind === "assistant_message").length, 1);
    assert.equal(page.events.at(-1).kind, "turn_end");
    assert.equal((await afterRestart.inputs()).inputs[0].delivery, "sent");
  } finally { await owned.stop(); }
}));

test("claimed dispatches cannot be delivered twice and do not expire just because time passes", async () => temporary(async dir => {
  let now = 2000;
  const control = new OwnedWebControl({ token, port: 0,
    path: join(dir, "claim.json"), now: () => now });
  const id = randomUUID();
  await control.sendInput({ id, text: "A prompt that must not be sent twice" });
  await control.claim({ inputId: id });
  assert.equal((await control.nextTask()).task, null);
  assert.deepEqual(await control.claim({ inputId: id }), { accepted: true, duplicate: true });
  now += 91_000;
  const result = await control.inputs();
  assert.equal(result.inputs[0].state, "claimed");
  assert.equal(result.inputs[0].error, null);
  assert.equal((await control.nextTask()).task, null);
  assert.deepEqual(await control.claim({ inputId: id }), { accepted: true, duplicate: true });
  assert.equal((await control.acknowledge({ inputId: id })).accepted, true);
}));

test("full-text updates replace canonical message and preserve a revision cursor", async () => temporary(async dir => {
  const control = new OwnedWebControl({ token, port: 0, path: join(dir, "revisions.json") });
  const { input } = await control.sendInput({ text: "A changing reply" });
  await control.claim({ inputId: input.id });
  await control.acknowledge({ inputId: input.id });
  for (let revision = 1; revision <= 70; revision++) {
    await control.snapshot({ inputId: input.id, revision,
      text: `Revision ${revision}: ` + "X".repeat(revision * 15), final: revision === 70 });
  }
  const result = await control.sessionEvents(input.sessionId, { from: 0 });
  assert.equal(result.events.filter(x => x.kind === "assistant_message").length, 1);
  assert.equal(result.events.length, 4);
  assert.equal(result.events.at(-1).kind, "turn_end");
  assert.equal(result.events.at(-2).message.text, "Revision 70: " + "X".repeat(70 * 15));
  const latest = await control.sessionEvents(input.sessionId, { from: 50 });
  assert.equal(latest.events.at(-2).kind, "assistant_message");
  assert.equal(latest.nextFrom, result.nextFrom);
}));

test("lost final snapshot acknowledgement is safely idempotent even after completion", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ token, port: 0, path: join(dir, "ack-loss.json") });
  const { input } = await owned.sendInput({ text: "Run one long Shell then finish" });
  await owned.claim({ inputId: input.id });
  await owned.acknowledge({ inputId: input.id });
  await owned.snapshot({ inputId: input.id, revision: 1,
    messageId: "commentary", text: "Running tool", settled: true });
  await owned.snapshot({ inputId: input.id, revision: 2,
    messageId: "final", text: "Tool succeeded", settled: true, final: true });
  // Assume Chrome never received the preceding HTTP response and generates a
  // new local revision when recovering the same completed final.
  const replay = await owned.snapshot({ inputId: input.id, revision: 3,
    messageId: "final", text: "Tool succeeded", settled: true, final: true });
  assert.equal(replay.accepted, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.sha256, createHash("sha256").update("Tool succeeded").digest("hex"));
  const events = (await owned.sessionEvents(input.sessionId)).events;
  assert.equal(events.filter(event => event.kind === "turn_end").length, 1);
  assert.equal(events.filter(event => event.kind === "assistant_message").length, 1);
  assert.equal(events.find(event => event.kind === "assistant_message").message.text,
    "Running tool\n\nTool succeeded");
  await assert.rejects(owned.snapshot({ inputId: input.id, revision: 4,
    messageId: "final", text: "Changed content", settled: true, final: true }),
  /Cannot revise a completed browser answer/);
}));

test("browser-owned MCP barrier returns only durably committed pre-tool segments", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ token, port: 0, path: join(dir, "barrier.json") });
  const input = (await owned.sendInput({ text: "Đọc mã nguồn" })).input;
  await owned.claim({ inputId: input.id });
  await owned.acknowledge({ inputId: input.id });
  const pending = owned.beforeTool({ inputId: input.id, toolIndex: 1 });
  let sync;
  for (let tries = 0; tries < 20 && !sync; tries++) {
    sync = await owned.pendingTool({ inputId: input.id });
    if (!sync) await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.equal(sync.toolIndex, 1);
  await owned.snapshot({ inputId: input.id, revision: 1, messageId: 'pre-tool-1',
    text: 'Tôi sẽ đọc file', settled: true });
  await owned.snapshot({ inputId: input.id, revision: 2, messageId: 'pre-tool-2',
    text: 'Đang mở cấu hình', settled: true });
  assert.deepEqual(await owned.acknowledgeTool({ inputId: input.id, id: sync.id }),
    { accepted: true });
  assert.deepEqual((await pending).segments, [
    { id: 'pre-tool-1', text: 'Tôi sẽ đọc file' },
    { id: 'pre-tool-2', text: 'Đang mở cấu hình' },
  ]);
  assert.equal(await owned.pendingTool({ inputId: input.id }), null);
  await assert.rejects(owned.acknowledgeTool({ inputId: input.id, id: sync.id }),
    /Unknown or stale/);
}));

test("browser tool-order barrier is cancelled by its Session V2 owner, not by a short wall clock", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ token, port: 0, path: join(dir, "barrier-cancel.json") });
  const input = (await owned.sendInput({ text: "Shell đang chạy" })).input;
  await owned.claim({ inputId: input.id });
  await owned.acknowledge({ inputId: input.id });
  const owner = new AbortController();
  const waiting = owned.beforeTool({ inputId: input.id, toolIndex: 1, signal: owner.signal });
  let barrier;
  for (let attempt = 0; attempt < 20 && !barrier; attempt++) {
    barrier = await owned.pendingTool({ inputId: input.id });
    if (!barrier) await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.equal(barrier.toolIndex, 1);
  owner.abort();
  await assert.rejects(waiting, /Tool ordering was cancelled/);
  assert.equal(await owned.pendingTool({ inputId: input.id }), null);
  const alreadyCancelled = owned.beforeTool({ inputId: input.id, toolIndex: 1,
    signal: owner.signal });
  await assert.rejects(alreadyCancelled, /Tool ordering was cancelled/);
}));

test("own browser extension → own Control API → native Responses preserves entire >4000-character answer", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ port: 0, token, path: join(dir, "control.json") });
  const control = await owned.start();
  const state = new CosConversations({ path: join(dir, "routing.json") });
  const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
    cos: new CosResponses({ cos: owned, pollMs: 8 }), conversationStore: state,
    deltaIntervalMs: 0 });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const input = async text => fetch(endpoint + "?hh_conversation_id=own-integrity", {
    method: "POST", headers,
    body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true, input: text, tools: [] }),
  });
  const extension = async (path, payload) => {
    const res = await fetch(control.endpoint + path, { method: payload === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    const body = await res.json();
    assert.equal(res.status, 200, `control ${path}: ${JSON.stringify(body)}`);
    return body;
  };
  const expected = "Lời đáp Unicode 🧪 áéíóú. ".repeat(570) + "TAIL-CHECK-OK";
  try {
    await extension("/v1/health");
    const first = await input("A long reply please");
    assert.equal(first.status, 200);
    const queued = await extension("/v1/next");
    assert.equal(queued.task.text.includes("A long reply please"), true);
    await extension("/v1/claim", { inputId: queued.task.id });
    await extension("/v1/receipt", { inputId: queued.task.id, url: "https://chatgpt.com/" });
    await extension("/v1/snapshot", { inputId: queued.task.id, revision: 1, text: expected.slice(0, 1000) });
    await extension("/v1/snapshot", { inputId: queued.task.id, revision: 2, text: expected, final: true });
    const sse = await first.text();
    const frames = sse.split("\n\n").filter(x => x.startsWith("event: "));
    const types = frames.map(x => x.match(/^event: (.+)$/m)[1]);
    const deltas = frames.filter(x => x.startsWith("event: response.output_text.delta"))
      .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta);
    assert.equal(types[0], "response.created");
    assert.equal(types.at(-1), "response.completed");
    assert.equal(types.filter(x => x === "response.completed").length, 1);
    assert.equal(deltas.join(""), expected);
    assert.equal(Buffer.compare(Buffer.from(deltas.join("")), Buffer.from(expected)), 0);
    assert.ok(expected.length > 4000);
    assert.equal(sse.includes("TAIL-CHECK-OK"), true);
    // Reuse a browser conversation (no COS read, no third-party Control API).
    const second = await input("Continue in the same chat");
    const next = await extension("/v1/next");
    assert.equal(next.task.sessionId, queued.task.sessionId);
    await extension("/v1/claim", { inputId: next.task.id });
    await extension("/v1/receipt", { inputId: next.task.id });
    await extension("/v1/snapshot", { inputId: next.task.id, revision: 1, text: "Continued", final: true });
    assert.match(await second.text(), /response.completed/);
  } finally { await gateway.stop(); await owned.stop(); }
}));

test("completed commentary and final each appear in exactly one SSE delta before terminal", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ port: 0, token, path: join(dir, "segments.json") });
  const control = await owned.start();
  const conversations = new CosConversations({ path: join(dir, "sessions.json") });
  const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
    cos: new CosResponses({ cos: owned, pollMs: 15 }), conversationStore: conversations,
    bufferFinalText: false, deltaIntervalMs: 0 });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const extension = async (path, input) => {
    const res = await fetch(control.endpoint + path, {
      method: input === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
    const result = await res.json();
    assert.equal(res.status, 200, `control ${path}: ${JSON.stringify(result)}`);
    return result;
  };
  const before = "Mình sẽ đọc file qua MCP. ✅";
  const after = "Đã đọc xong:\n**README.md**\n```text\nMột dòng\n```";
  try {
    await extension("/v1/health");
    const response = await fetch(endpoint + "?hh_conversation_id=completed-segments", {
      method: "POST", headers,
      body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true,
        input: "Read README", tools: [] }),
    });
    assert.equal(response.status, 200);
    const task = (await extension("/v1/next")).task;
    await extension("/v1/claim", { inputId: task.id });
    await extension("/v1/receipt", { inputId: task.id, url: "https://chatgpt.com/" });
    const push = (revision, messageId, text, final = false) =>
      extension("/v1/snapshot", { inputId: task.id, revision, messageId,
        text, settled: true, final,
        sha256: createHash("sha256").update(text).digest("hex") });
    await push(1, "commentary-1", before);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let initial = "";
    for (let i = 0; i < 30 && !initial.includes("response.output_text.delta"); i++) {
      const part = await reader.read();
      assert.equal(part.done, false);
      initial += decoder.decode(part.value, { stream: true });
    }
    assert.match(initial, /response.output_text.delta/);
    assert.doesNotMatch(initial, /response.completed/);
    await push(2, "commentary-1", before); // idempotent after worker restart
    await push(3, "answer-2", after, true);
    let remainder = "";
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      remainder += decoder.decode(part.value, { stream: true });
    }
    const frames = (initial + remainder).split("\n\n").filter(part => part.startsWith("event: "));
    const deltas = frames.filter(part => part.startsWith("event: response.output_text.delta"))
      .map(part => JSON.parse(part.match(/^data: (.+)$/m)[1]).delta);
    assert.deepEqual(deltas, [before, "\n\n" + after]);
    assert.equal(frames.filter(part => part.startsWith("event: response.completed")).length, 1);
    assert.equal(frames.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
    assert.equal(deltas.join(""), before + "\n\n" + after);
    assert.equal((await owned.session(task.sessionId)).session.lastTurnOutcome, "completed");
    const events = await owned.sessionEvents(task.sessionId);
    assert.equal(events.events.filter(evt => evt.kind === "assistant_message").length, 1);
    assert.equal(events.events.find(evt => evt.kind === "assistant_message").message.segments.length, 2);
  } finally { await gateway.stop(); await owned.stop(); }
}));

test("two completed messages collapsed between provider polls still produce two distinct SSE deltas", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ port: 0, token, path: join(dir, "collapsed.json") });
  const conversations = new CosConversations({ path: join(dir, "routes.json") });
  const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
    cos: new CosResponses({ cos: owned, pollMs: 400 }), conversationStore: conversations,
    bufferFinalText: false, deltaIntervalMs: 0 });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  try {
    // The fake Control is in-process; mark Chrome's health before model delivery.
    await owned.nextTask();
    const response = await fetch(endpoint + "?hh_conversation_id=collapsed-burst", {
      method: "POST", headers, body: JSON.stringify({
        model: COS_NATIVE_MODEL, stream: true, input: "Two-stage answer", tools: [],
      }),
    });
    assert.equal(response.status, 200);
    let task;
    for (let i = 0; i < 50 && !task; i++) {
      task = (await owned.nextTask()).task;
      if (!task) await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(task);
    await owned.claim({ inputId: task.id });
    await owned.acknowledge({ inputId: task.id });
    await owned.snapshot({ inputId: task.id, revision: 1, text: "Trung gian",
      messageId: "mid-1", settled: true });
    await owned.snapshot({ inputId: task.id, revision: 2, text: "Cuối ✅",
      messageId: "final-2", settled: true, final: true });
    const frames = (await response.text()).split("\n\n").filter(f => f.startsWith("event: "));
    const deltas = frames.filter(f => f.startsWith("event: response.output_text.delta"))
      .map(f => JSON.parse(f.match(/^data: (.+)$/m)[1]).delta);
    assert.deepEqual(deltas, ["Trung gian", "\n\nCuối ✅"]);
    assert.equal(frames.filter(f => f.startsWith("event: response.completed")).length, 1);
  } finally { await gateway.stop(); await owned.stop(); }
}));

test("interleaved commentary and final Markdown cross native Responses as ordered whole-message SSE deltas", async () => temporary(async dir => {
  const owned = new OwnedWebControl({ port: 0, token, path: join(dir, "interleaved.json") });
  const conversations = new CosConversations({ path: join(dir, "interleaved-routes.json") });
  const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
    cos: new CosResponses({ cos: owned, pollMs: 10 }), conversationStore: conversations,
    bufferFinalText: false, deltaIntervalMs: 0 });
  const { endpoint } = await gateway.start();
  const messages = [
    "Mình đang kiểm tra cấu trúc repo. 🔎",
    "Đã đọc xong phần A. Tiếp tục kiểm tra phần B…",
    "## Kết quả ✅\n\nCó **hai thay đổi** trong [README](https://example.com/readme).\n\n```ts\nconst ok = `đúng`;\n```\n\nKẾT-THÚC-🧪",
  ];
  try {
    await owned.nextTask(); // mark extension delivery as available
    const response = await fetch(endpoint + "?hh_conversation_id=interleaved-sse", {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true,
        input: "Review README", tools: [] }),
    });
    assert.equal(response.status, 200);
    let task;
    for (let attempt = 0; attempt < 50 && !task; attempt++) {
      task = (await owned.nextTask()).task;
      if (!task) await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(task, "the browser should receive one input correlated to this Responses stream");
    await owned.claim({ inputId: task.id });
    await owned.acknowledge({ inputId: task.id });
    const push = (revision, messageId, text, final = false) => owned.snapshot({
      inputId: task.id, revision, messageId, text, settled: true, final,
      sha256: createHash("sha256").update(text).digest("hex"),
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    async function receiveUntilDeltas(count) {
      while ((raw.match(/event: response\.output_text\.delta/g) ?? []).length < count) {
        const part = await reader.read();
        assert.equal(part.done, false, `missing SSE delta ${count}`);
        raw += decoder.decode(part.value, { stream: true });
      }
    }
    await push(1, "commentary-one", messages[0]);
    await receiveUntilDeltas(1);
    assert.doesNotMatch(raw, /event: response\.completed/,
      "completed commentary must not close the response while the model uses tools");
    assert.equal((await owned.session(task.sessionId)).session.lastTurnOutcome, null);

    // The next message arrives later, and reattaching the watcher can replay
    // the first one after it has already been durably committed.
    await push(2, "commentary-one", messages[0]);
    await push(3, "commentary-two", messages[1]);
    await receiveUntilDeltas(2);
    assert.doesNotMatch(raw, /event: response\.completed/);
    await push(4, "commentary-one", messages[0]);
    await push(5, "final-answer", messages[2], true);

    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      raw += decoder.decode(part.value, { stream: true });
    }
    raw += decoder.decode();
    const frames = raw.split("\n\n").filter(item => item.startsWith("event: "));
    const types = frames.map(item => item.match(/^event: ([^\n]+)/)[1]);
    const deltas = frames.filter(item => item.startsWith("event: response.output_text.delta"))
      .map(item => JSON.parse(item.match(/^data: (.+)$/m)[1]).delta);
    const expected = [messages[0], "\n\n" + messages[1], "\n\n" + messages[2]];
    assert.deepEqual(deltas, expected, `one complete delta for each immutable assistant message, in source order; ` +
      `events=${types.join(",")}; failure=${JSON.stringify(frames.filter(f => f.startsWith("event: response.failed")).map(f => f.slice(0, 600)))}; ` +
      `control=${JSON.stringify((await owned.sessionEvents(task.sessionId)).events.map(evt =>
        ({ kind: evt.kind, final: evt.final, segments: evt.message?.segments?.length, chars: evt.message?.text?.length })))}`);
    assert.equal(Buffer.compare(Buffer.from(deltas.join("")), Buffer.from(messages.join("\n\n"))), 0,
      "Markdown, Unicode and code fences must survive the SSE boundary byte-for-byte");
    assert.equal(types.filter(type => type === "response.completed").length, 1);
    assert.equal(types.at(-1), "response.completed");
    assert.ok(types.indexOf("response.output_text.done") < types.indexOf("response.completed"));
    assert.equal((await owned.session(task.sessionId)).session.lastTurnOutcome, "completed");
    const events = await owned.sessionEvents(task.sessionId);
    const answer = events.events.find(item => item.kind === "assistant_message");
    assert.deepEqual(answer.message.segments.map(item => item.id),
      ["commentary-one", "commentary-two", "final-answer"], "duplicate IDs cannot reappend old messages");
  } finally { await gateway.stop(); await owned.stop(); }
}));

test("independent HTTP MCP host exposes native schemas with its own URL credential", async () => {
  const mcp = createOwnedMcpHttp({ port: 0, token, proxyKey: key });
  const { endpoint } = await mcp.start();
  try {
    const bad = await fetch(endpoint.replace(token, "bad"), { method: "POST", body: "{}" });
    assert.equal(bad.status, 404);
    const rpc = async (method, id) => {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const initialized = await rpc("initialize", 1);
    assert.equal(initialized.result.serverInfo.name, "homegrowh-harness-tool-relay");
    const tools = (await rpc("tools/list", 2)).result.tools;
    const canonicalPaths = ["tool_definitions.json", "tool_groups/standard.json", "tool_groups/computer_use.json"];
    const canonical = (await Promise.all(canonicalPaths.map(async path =>
      JSON.parse(await readFile(new URL(`../../../package/tools/src/${path}`, import.meta.url), "utf8")))))
      .flat().map(entry => entry.function);
    assert.deepEqual(tools.map(tool => tool.name).sort(),
      [...canonical.map(tool => `hh_${tool.name}`), "harness_call"].sort(),
      "HTTP catalog must expose every canonical tool and exactly one legacy dispatcher");
    for (const definition of canonical) {
      assert.deepEqual(tools.find(tool => tool.name === `hh_${definition.name}`)
        .inputSchema.properties.arguments, definition.parameters);
    }
    assert.ok(tools.some(tool => tool.name === "hh_LoadTool"));
    assert.ok(tools.some(tool => tool.name === "harness_call"));
  } finally { await mcp.stop(); }
});

test("independent HTTP MCP GET subscription receives schema change and re-lists the new definition", async () =>
  temporary(async dir => {
    const schemaFile = join(dir, "tools.json");
    const oldSchema = [{ name: "read", parameters: { type: "object",
      properties: { filePath: { type: "string" } }, required: ["filePath"] } }];
    const newSchema = [{ name: "read", parameters: { type: "object",
      properties: { reads: { type: "array", items: { type: "string" } } }, required: ["reads"] } }];
    const { writeFile } = await import("node:fs/promises");
    await writeFile(schemaFile, JSON.stringify(oldSchema));
    const mcp = createOwnedMcpHttp({ port: 0, token, proxyKey: key, heartbeatMs: 5000,
      catalogWatchPaths: [schemaFile],
      definitions: () => JSON.parse(readFileSync(schemaFile, "utf8")) });
    const { endpoint } = await mcp.start();
    const controller = new AbortController();
    try {
      const initResponse = await fetch(endpoint, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1 }) });
      assert.equal((await initResponse.json()).result.capabilities.tools.listChanged, true);
      const stream = await fetch(endpoint, { headers: { accept: "text/event-stream" },
        signal: controller.signal });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      const initial = await reader.read();
      assert.match(new TextDecoder().decode(initial.value), /hh-mcp-catalog/);
      await writeFile(schemaFile, JSON.stringify(newSchema));
      let timeout;
      const notification = await Promise.race([reader.read(), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("MCP GET subscriber missed catalog change")), 2500);
      })]).finally(() => clearTimeout(timeout));
      assert.match(new TextDecoder().decode(notification.value), /notifications\/tools\/list_changed/);
      const listed = await fetch(endpoint, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 2 }) });
      assert.deepEqual((await listed.json()).result.tools[0].inputSchema.properties.arguments.required,
        ["reads"]);
    } finally {
      controller.abort();
      await mcp.stop();
    }
  }));

test("independent MCP HTTP keeps a long registered tool call alive via negotiated SSE, then returns its real result", async () => {
  let acceptTool;
  const seen = new Promise(resolve => { acceptTool = resolve; });
  let releaseTool;
  const finished = new Promise(resolve => { releaseTool = resolve; });
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the JSON request */ }
    acceptTool();
    await finished;
    if (!res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "Shell completed" }] }));
    }
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const mcp = createOwnedMcpHttp({ port: 0, token, proxyKey: key,
    providerPort: upstream.address().port, heartbeatMs: 15 });
  const { endpoint } = await mcp.start();
  const rpc = { jsonrpc: "2.0", id: 42, method: "tools/call", params: {
    name: "hh_read", arguments: {
      turn_token: "hhcos_" + "a".repeat(32),
      arguments: { reads: [{ filePath: "README.md" }] },
    },
  } };
  try {
    const response = await fetch(endpoint, { method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
    }, body: JSON.stringify(rpc) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    await seen;
    while ((raw.match(/: hh-mcp-tool-pending/g) ?? []).length < 3) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      raw += decoder.decode(chunk.value, { stream: true });
    }
    assert.doesNotMatch(raw, /^event: message$/m, "no fabricated success before Session V2");
    releaseTool();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      raw += decoder.decode(chunk.value, { stream: true });
    }
    const messages = raw.split("\n\n").filter(part => part.startsWith("event: message"));
    assert.equal(messages.length, 1);
    assert.deepEqual(JSON.parse(messages[0].match(/^data: (.+)$/m)[1]), {
      jsonrpc: "2.0", id: 42, result: {
        content: [{ type: "text", text: "Shell completed" }],
      },
    });
    const plain = await fetch(endpoint, { method: "POST", headers: {
      "content-type": "application/json", accept: "application/json",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 43, method: "ping" }) });
    assert.match(plain.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(await plain.json(), { jsonrpc: "2.0", id: 43, result: {} });
  } finally {
    releaseTool();
    await mcp.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});
