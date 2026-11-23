import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { DatabaseSync } from "node:sqlite";
import { createCodexCacheState, createGateway } from "../dist/backend/plugin.public.mjs";
const secret = "durable-cache-test-key-0123456789abcdef0123456789abcdef";
const owner = "account-a:account-a";
const id = "test-conversation";
const endpoint = "wss://chatgpt.com/backend-api/codex/responses";
const moduleUrl = new URL("../dist/backend/plugin.public.mjs", import.meta.url).href;
function directory() {
  const base = resolve(import.meta.dirname, "../../../.verify-codex-durable");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "case-"));
  mkdirSync(join(root, "project", id), { recursive: true });
  return { root, file: join(root, "project", id, "codex-cache.sqlite"),
    store: () => createCodexCacheState({ databaseRoot: root, secret }),
    close: () => rmSync(root, { recursive: true, force: true }) };
}

test("current Host flat conversation directory persists encrypted cache without inventing a project", () => {
  const base = resolve(import.meta.dirname, "../../../.verify-codex-durable");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "flat-"));
  const conversation = join(root, id);
  const file = join(conversation, "codex-cache.sqlite");
  try {
    mkdirSync(conversation);
    const store = createCodexCacheState({ databaseRoot: root, secret });
    assert.deepEqual(store.load(owner, id), {});
    store.save(owner, id, { turnRouting: { turn: "loop:first", token: "token-1" } });
    assert.equal(store.load(owner, id).turnRouting.token, "token-1");
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(join(root, "project", id)), false,
      "The gateway must not invent a legacy project directory");

    // If both layouts contain a matching identity, fail closed rather than
    // picking one and inadvertently crossing conversation cache ownership.
    const original = readFileSync(file);
    mkdirSync(join(root, "project", id), { recursive: true });
    assert.throws(() => store.load(owner, id),
      error => error?.source === "codex_gateway" && error?.operation === "cache_state"
        && error?.message === "Ambiguous Codex cache conversation ID");
    assert.deepEqual(readFileSync(file), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("first HTTP Codex request uses flat Host conversation storage, not a 502 cache error", async () => {
  const base = resolve(import.meta.dirname, "../../../.verify-codex-durable");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "flat-http-"));
  mkdirSync(join(root, id));
  let gateway, upstreamCalls = 0;
  try {
    gateway = createGateway({
      apiKey: secret, port: 0, cacheDatabaseRoot: root, websocketMode: "off",
      credentialManager: {
        load: async () => null,
        status: () => ({ activeAccountId: "account-a" }),
        access: async () => ({ token: "fake-token", accountId: "account-a" }),
      },
      fetchImpl: async () => {
        upstreamCalls++;
        return new Response('data: {"type":"response.completed","response":{"id":"response-flat","output":[]}}\n\n',
          { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const { endpoint } = await gateway.start();
    const response = await fetch(endpoint + "?hh_conversation_id=" + id, {
      method: "POST",
      headers: { Authorization: secret, "Content-Type": "application/json", "X-HH-Loop-Id": "flat-loop" },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "hello" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(upstreamCalls, 1);
    assert.match(await response.text(), /response-flat/);
    const restored = createCodexCacheState({ databaseRoot: root, secret }).load(owner, id);
    assert.equal(restored.identity.sessionId, id);
    assert.equal(restored.turnRouting.turn, "loop:flat-loop");
  } finally {
    await gateway?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy routing pins are discarded and never carried into new encrypted revisions", () => {
  const fixture = directory();
  try {
    fixture.store().save(owner, id, { routingPins: {
      "https://chatgpt.com/backend-api/codex/responses": {
        __oailb: { value: "old-disk-route", expires: 100000 },
      },
    } });
    assert.equal(fixture.store().load(owner, id).routingPins, undefined,
      "the gateway must not load routing cookies from legacy cache state");
    fixture.store().save(owner, id, { prefixFingerprint: "unchanged", routingPins: {
      "https://chatgpt.com/backend-api/codex/responses": { __cflb: { value: "old-edge" } },
    } });
    assert.equal(fixture.store().load(owner, id).routingPins, undefined,
      "new cache revisions must not persist routing cookies");
    assert.equal(fixture.store().load(owner, id).prefixFingerprint, "unchanged");
    assert.ok(!readFileSync(fixture.file).includes(Buffer.from("old-disk-route")));
  } finally { fixture.close(); }
});

test("independent Node process sees synchronized encrypted state after immediate process exit", () => {
  const fixture = directory();
  try {
    const script = `import { createCodexCacheState } from ${JSON.stringify(moduleUrl)};
      createCodexCacheState({databaseRoot:${JSON.stringify(fixture.root)},secret:${JSON.stringify(secret)}})
        .save(${JSON.stringify(owner)},${JSON.stringify(id)},{turnRouting:{turn:"hash",token:"secret-turn-token"}});
      process.exit(37);`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });
    assert.equal(child.status, 37, child.stderr);
    assert.equal(fixture.store().load(owner, id).turnRouting.token, "secret-turn-token");
    assert.ok(!readFileSync(fixture.file).includes(Buffer.from("secret-turn-token")));
  } finally { fixture.close(); }
});

test("state revisions retain completed snapshot through later failures, other accounts and partial patches", () => {
  const fixture = directory();
  try {
    fixture.store().save(owner, id, { completed: { response: { id: "resp-1", output: [] } } });
    fixture.store().save(owner, id, { prefixFingerprint: "same-prefix" });
    fixture.store().save("account-b", id, { prefixFingerprint: "other-prefix" });
    assert.equal(fixture.store().load(owner, id).completed.response.id, "resp-1");
    assert.equal(fixture.store().load(owner, id).prefixFingerprint, "same-prefix");
    const db = new DatabaseSync(fixture.file);
    try { assert.equal(db.prepare("SELECT count(*) AS n FROM cache_revisions").get().n, 3); }
    finally { db.close(); }
  } finally { fixture.close(); }
});

test("wrong key or corrupted state fails closed without replacing the original database", () => {
  const fixture = directory();
  try {
    fixture.store().save(owner, id, { turnRouting: { token: "keep" } });
    const original = readFileSync(fixture.file);
    assert.throws(() => createCodexCacheState({ databaseRoot: fixture.root, secret: "wrong-key" }).load(owner, id),
      error => error.source === "codex_gateway" && error.operation === "cache_state");
    assert.deepEqual(readFileSync(fixture.file), original);
    writeFileSync(fixture.file, "synthetic damaged database");
    assert.throws(() => fixture.store().load(owner, id));
    assert.equal(readFileSync(fixture.file, "utf8"), "synthetic damaged database");
  } finally { fixture.close(); }
});

test("failed SQLite write does not erase the previous synchronized state", () => {
  const fixture = directory();
  try {
    fixture.store().save(owner, id, { prefixFingerprint: "preserve" });
    const db = new DatabaseSync(fixture.file);
    db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON cache_revisions BEGIN SELECT RAISE(ABORT,'synthetic disk failure'); END"); db.close();
    assert.throws(() => fixture.store().save(owner, id, { prefixFingerprint: "lost" }));
    assert.equal(fixture.store().load(owner, id).prefixFingerprint, "preserve");
  } finally { fixture.close(); }
});

test("conversation resolver refuses missing, ambiguous and traversal IDs rather than guessing a different project", () => {
  const fixture = directory();
  try {
    assert.throws(() => fixture.store().load(owner, "../escape"));
    assert.throws(() => fixture.store().load(owner, "missing-conversation"));
    mkdirSync(join(fixture.root, "other-project", id), { recursive: true });
    assert.throws(() => fixture.store().load(owner, id));
  } finally { fixture.close(); }
});

test("hard-killed Gateway restores same-turn state but not cookies without Session/Chat Workspace changes", { timeout: 20000 }, async () => {
  const fixture = directory();
  const server = createServer(); const wss = new WebSocketServer({ server });
  const handshakes = [], requests = [], warmups = [];
  wss.on("headers", headers => {
    headers.push("Set-Cookie: __oailb=durable-worker; Path=/; Max-Age=3600; Secure");
    headers.push(`x-codex-turn-state: token-${handshakes.length + 1}`);
  });
  wss.on("connection", (socket, request) => {
    handshakes.push(request.headers);
    socket.on("message", raw => {
      const body = JSON.parse(raw.toString());
      (body.generate === false ? warmups : requests).push(body);
      socket.send(JSON.stringify({ type: "response.completed", response: {
        id: body.generate === false ? `warm-${warmups.length}` : `resp-${requests.length}`,
        status: "completed", output: [],
      } }));
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const local = `ws://127.0.0.1:${server.address().port}`;
  const gatewayUrl = new URL("../dist/backend/plugin.public.mjs", import.meta.url).href;
  const wsUrl = new URL("../node_modules/ws/wrapper.mjs", import.meta.url).href;
  let child;
  async function start() {
    const script = `import { createGateway } from ${JSON.stringify(gatewayUrl)};
      import { WebSocket } from ${JSON.stringify(wsUrl)};
      class Local extends WebSocket { constructor(url, options) { super(${JSON.stringify(local)},options); } }
      const gateway=createGateway({apiKey:${JSON.stringify(secret)},port:0,websocketMode:'auto',cacheDatabaseRoot:${JSON.stringify(fixture.root)},
        websocketEndpoint:${JSON.stringify(endpoint)},WebSocketClass:Local,
        credentialManager:{load:async()=>null,status:()=>({connected:true,activeAccountId:'account-a'}),
          access:async()=>({token:'mock',accountId:'account-a'})}});
      process.send(await gateway.start());`;
    child = spawn(process.execPath, ["--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let stderr = ""; child.stderr.on("data", data => { stderr += data; });
    const value = await Promise.race([once(child, "message").then(([value]) => value),
      once(child, "exit").then(() => { throw new Error("Child gateway exited: " + stderr); })]);
    return value.endpoint;
  }
  async function kill() { if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
  } }
  async function send(url) {
    const response = await fetch(url + "?hh_conversation_id=" + id, { method: "POST",
      headers: { Authorization: secret, "Content-Type": "application/json", "X-HH-Loop-Id": "restart-loop" },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", instructions: "same prefix", input: "same user turn" }) });
    assert.equal(response.status, 200, await response.clone().text()); await response.text();
  }
  try {
    await send(await start());
    await kill(); // No stop(), no finally(), no in-memory handoff.
    await send(await start());
    assert.equal(handshakes.length, 2);
    assert.ok(handshakes.every(headers => headers["x-hh-loop-id"] === undefined));
    assert.equal(handshakes[1].cookie, undefined,
      "the new gateway process must not reuse a cookie from the previous process");
    assert.equal(handshakes[1]["x-codex-turn-state"], "token-1",
      "restore routing before the new WS handshake, not only inside response.create");
    assert.equal(warmups[1].client_metadata["x-codex-turn-state"], "token-1");
    assert.deepEqual(warmups[1].input, warmups[0].input);
    assert.equal(requests[1].prompt_cache_key, requests[0].prompt_cache_key);
    assert.equal(warmups[1].previous_response_id, null);
    assert.equal(requests[1].previous_response_id, "warm-2", "never revive a dead socket predecessor");
    assert.equal(fixture.store().load(owner, id).completed.response.id, "resp-2");
  } finally {
    await kill(); for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve)); fixture.close();
  }
});


test("SQLite recovers prior durable revision when a process dies inside an unfinished transaction", { timeout: 10000 }, async () => {
  const fixture = directory(); let child;
  try {
    fixture.store().save(owner, id, { prefixFingerprint: "durable-before-crash" });
    const script = `import {DatabaseSync} from 'node:sqlite';
      const db=new DatabaseSync(${JSON.stringify(fixture.file)});
      db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      db.prepare("INSERT INTO cache_revisions(owner,payload) VALUES(?,?)").run('unfinished-owner',Buffer.from('uncommitted'));
      process.send('transaction-open'); setInterval(()=>{},1000);`;
    child = spawn(process.execPath, ["--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    await once(child, "message"); const exited=once(child,"exit"); child.kill("SIGKILL"); await exited;
    assert.equal(fixture.store().load(owner,id).prefixFingerprint,"durable-before-crash");
    const db=new DatabaseSync(fixture.file);
    try { assert.equal(db.prepare("SELECT count(*) AS n FROM cache_revisions").get().n,1); }
    finally {db.close();}
  } finally {
    if(child && child.exitCode===null && child.signalCode===null) { const done=once(child,"exit");child.kill("SIGKILL");await done; }
    fixture.close();
  }
});
