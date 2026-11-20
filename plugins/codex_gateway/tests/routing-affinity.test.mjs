import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createGateway } from "../dist/backend/plugin.public.mjs";

const https = "https://chatgpt.com/backend-api/codex/responses";
const wss = https.replace("https:", "wss:");
const routeCookie = "__oailb=route; Path=/backend-api; Max-Age=60; Secure; HttpOnly";

test("production gateway and WebSocket omit routing cookie storage and replay", () => {
  for (const file of ["gateway.mts", "websocket.mts"]) {
    const src = readFileSync(new URL("../src/backend/" + file, import.meta.url), "utf8");
    assert.doesNotMatch(src, /routingAffinity|createCodexRoutingAffinity|routingPinReused/);
    assert.doesNotMatch(src, /\bCookie\s*:/, "no outgoing Cookie header must be synthesized");
  }
});

test("HTTP never replays provider cookies on retry, account switch or conversation change", async () => {
  const key = "test-no-route-cookie-0123456789abcdef0123456789abcdef";
  const requests = [];
  let account = "a";
  const gateway = createGateway({ apiKey: key, port: 0, websocketMode: "off",
    credentialManager: { load: async () => null, status: () => ({ connected: true, activeAccountId: account }),
      access: async () => ({ token: "mock-token", accountId: account }) },
    fetchImpl: async (_url, options) => {
      requests.push(options);
      const headers = new Headers({ "Set-Cookie": routeCookie, "Content-Type": "text/event-stream" });
      headers.append("Set-Cookie", "__cflb=edge; Path=/; Secure");
      headers.append("Set-Cookie", "chatgpt_session=never-store; Path=/; Secure");
      return requests.length === 1 ? new Response('{"error":{"message":"synthetic failure"}}', { status: 503, headers })
        : new Response('data: {"type":"response.completed"}\n\n', { headers });
    },
  });
  try {
    const { endpoint: local } = await gateway.start();
    async function send(conversation) {
      const response = await fetch(local + "?hh_conversation_id=" + conversation, {
        method: "POST", headers: { Authorization: key },
        body: JSON.stringify({ model: "codex/gpt-5.6-luna", input: "unchanged request" }),
      });
      assert.equal(response.headers.get("set-cookie"), null);
      await response.text(); return response.status;
    }
    assert.equal(await send("c"), 503);
    assert.equal(await send("c"), 200);
    account = "b"; assert.equal(await send("c"), 200);
    account = "a"; assert.equal(await send("d"), 200);
    assert.equal(requests.length, 4);
    assert.ok(requests.every(x => x.headers.Cookie === undefined));
    assert.equal(requests[1].redirect, "error");
    assert.equal(requests[1].headers["session-id"], requests[0].headers["session-id"]);
    assert.equal(requests[1].body, requests[0].body, "failed request must not change retry payload");
  } finally { await gateway.stop(); }
});

test("failed WS upgrade cannot inject provider cookies into HTTP fallback", async () => {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nSet-Cookie: " + routeCookie
      + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  class LocalWebSocket extends WebSocket {
    constructor(url, options) {
      assert.equal(url, wss);
      super("ws://127.0.0.1:" + server.address().port, options);
    }
  }
  let captured;
  const key = "test-upgrade-no-cookie-0123456789abcdef0123456789abcdef";
  const gateway = createGateway({ apiKey: key, port: 0, websocketMode: "auto",
    websocketEndpoint: wss, WebSocketClass: LocalWebSocket,
    credentialManager: { load: async () => null, status: () => ({ connected: true }),
      access: async () => ({ token: "mock-token", accountId: "a" }) },
    fetchImpl: async (_url, options) => { captured = options;
      return new Response('data: {"type":"response.completed"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      }); },
  });
  try {
    const { endpoint: local } = await gateway.start();
    const response = await fetch(local + "?hh_conversation_id=c", {
      method: "POST", headers: { Authorization: key },
      body: JSON.stringify({ model: "codex/gpt-5.6-luna", input: "Hello" }),
    });
    assert.equal(response.status, 200); await response.text();
    assert.equal(captured.headers.Cookie, undefined);
  } finally { await gateway.stop(); await new Promise(resolve => server.close(resolve)); }
});
