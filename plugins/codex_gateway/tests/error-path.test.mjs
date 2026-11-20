import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { is_hh_error } from "../../../package/error_contract/error.mjs";
import { runWorker } from "../dist/backend/plugin.public.mjs";
import { openCodexSetupPanel, closeCodexSetupPanel } from "../dist/backend/plugin.public.mjs";
import { readCodexAuthState, probeCodexGateway, testCodexResponse } from "../dist/setup-local-key.mjs";

const root = { source: "filesystem", operation: "read", type: "system_error",
  message: "Access denied", data: [{ code: "EACCES", path: "vault.json", api: "readFile" }], causes: [] };
const workerUrl = body => new URL("data:text/javascript," + encodeURIComponent(
  'import { parentPort } from "node:worker_threads"; ' + body));
const workerFactory = body => workerData => new Worker(workerUrl(body), { workerData });

test("worker forwards full HHError across structured clone and cleans up", async () => {
  await assert.rejects(runWorker(workerFactory(`parentPort.postMessage({value:null,error:${JSON.stringify(root)}})`),
    { operation: "test_worker" }), error => {
    assert.deepEqual(error, root); return true;
  });
  const value = await runWorker(workerFactory('parentPort.postMessage({value:42,error:null}); setInterval(()=>{},1000)'),
    { operation: "test_worker" });
  assert.equal(value, 42);
});

test("worker exit, timeout and malformed packets are explicit failures", async () => {
  for (const [body, type] of [
    ['process.exit(7)', "worker_error"],
    ['setInterval(()=>{},1000)', "timeout_error"],
    ['parentPort.postMessage({ok:false,message:"lost"})', "protocol_error"],
  ]) {
    await assert.rejects(runWorker(workerFactory(body), { operation: "test_worker", timeoutMs: 1000 }), error => {
      assert.ok(is_hh_error(error)); assert.equal(error.type, type); return true;
    });
  }
});

test("panel HTTP preserves causes and reports the same error to its backend owner", async () => {
  const reported = [];
  const origin = "http://127.0.0.1:54321";
  const opened = await openCodexSetupPanel("error-path", origin, {
    getAccounts: async () => { throw root; }, onError: error => reported.push(error),
  });
  try {
    const response = await fetch(new URL("accounts", opened.url), { headers: { Origin: origin } });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { value: null, error: root });
    assert.strictEqual(reported[0], root);
  } finally { await closeCodexSetupPanel("error-path"); }
});

test("status observations retain unexpected network and decrypt errors", async () => {
  const native = Object.assign(new Error("connect failed", { cause: root }), { code: "EACCES" });
  const status = await probeCodexGateway({ key: "a".repeat(40), fetchImpl: async () => { throw native; } });
  assert.equal(status.running, false);
  assert.ok(is_hh_error(status.errors[0]));
  assert.equal(status.errors[0].data[0].code, "EACCES");
  assert.deepEqual(status.errors[0].causes, [root]);
  const auth = await readCodexAuthState({ key: null });
  assert.equal(auth.hasKey, false);
  assert.deepEqual(auth.errors, []);
});

test("worker native errors retain code, path, operation and nested causes; cancel is explicit", async () => {
  await assert.rejects(runWorker(workerFactory(
    'throw Object.assign(new Error("OS read failed", {cause:' + JSON.stringify(root) + '}), {code:"EACCES",path:"vault.json",errno:5,syscall:"read"})'),
    { operation: "read_worker" }), error => {
    assert.ok(is_hh_error(error)); assert.equal(error.operation, "read_worker");
    assert.equal(error.data[0].code, "EACCES"); assert.equal(error.data[0].path, "vault.json");
    assert.deepEqual(error.causes, [root]); return true;
  });
  const abort = new AbortController();
  const task = runWorker(workerFactory('setInterval(()=>{},1000)'), { operation: "cancel_worker", signal: abort.signal });
  abort.abort();
  await assert.rejects(task, error => error.type === "cancelled" && is_hh_error(error));
});

test("Responses diagnostic flags retain the exact HHError from HTTP and SSE failures", async () => {
  for (const response of [
    Response.json({error: root}, {status:503}),
    new Response('data: ' + JSON.stringify({type:"error",error:root}) + '\n\n'),
  ]) {
    const result = await testCodexResponse({ key: "a".repeat(40), fetchImpl: async () => response });
    assert.equal(result.ok, false); assert.equal(result.message, root.message);
    assert.deepEqual(result.errors, [root]);
  }
  const result = await testCodexResponse({ key: "a".repeat(40), fetchImpl: async () =>
    new Response('data: {"type":"response.completed"}\n\n') });
  assert.equal(result.ok, true); assert.deepEqual(result.errors, []);
});
