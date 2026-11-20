import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createProcessBuffer } from "../runtime/process_buffer.mjs";

test("published and legacy transport entrypoints share the exact same runtime functions", async () => {
  const published = await import("@hh/plugin/process-buffer");
  const legacy = await import("../runtime/process_buffer.mjs");
  assert.strictEqual(published.createProcessBuffer, legacy.createProcessBuffer);
  assert.strictEqual(published.serveProcessBuffer, legacy.serveProcessBuffer);
});

test("Electron plugin runtime is a distinct Electron main process, not Node mode", async t => {
  const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url));
  const electronExecutable = require("electron");
  const transport = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url),
    { electron: true, executable: electronExecutable });
  t.after(() => transport.close());
  const result = await transport.invoke({ api: 8 });
  assert.equal(typeof result.electron, "string");
  assert.equal(result.nodeMode, false);
  const pid = transport.pid;
  assert.ok(pid > 0 && pid !== process.pid);
  await transport.close();
  assertProcessGone(pid);
});

function assertProcessGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" },
    `Owned child process ${pid} remains alive after close()`);
}

test("Host creates the extension process and returns complete buffered data", async t => {
  const transport = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
  t.after(() => transport.close());
  const result = await transport.invoke({ api: 1, input: { hello: "world" } });
  assert.notEqual(result.pid, process.pid);
  assert.equal(transport.pid, result.pid);
  assert.deepEqual(result.input, { hello: "world" });
  const structured = { value: 2n ** 60n, raw: new Uint8Array([0, 128, 255]) };
  const returned = await transport.invoke({ api: 1, input: structured });
  assert.deepEqual(returned.input, structured);
});

test("request IDs pair responses and mutations use FIFO ordering", async t => {
  const transport = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
  t.after(() => transport.close());
  const calls = [
    transport.invoke({ api: 2, input: { id: "first", delay: 20 } }),
    transport.invoke({ api: 2, input: { id: "second" } }),
    transport.invoke({ api: 5, input: { value: "a" } }),
    transport.invoke({ api: 5, input: { value: "b" } }),
  ];
  const [first, second, a, b] = await Promise.all(calls);
  assert.deepEqual([first, second], [{ id: "first" }, { id: "second" }]);
  assert.deepEqual(a, ["a"]);
  assert.deepEqual(b, ["a", "b"]);
});

test("worker errors and process exit fail pending promises rather than hanging", async t => {
  const transport = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
  t.after(() => transport.close());
  await assert.rejects(transport.invoke({ api: 3, input: {} }), /Worker-side failure/);
  await assert.rejects(transport.invoke({ api: 4, input: {} }), /Extension process (?:exited|disconnected)/);
  // A crashed backend does not poison future isolated process launches.
  const retry = await transport.invoke({ api: 1, input: { retry: true } });
  assert.deepEqual(retry.input, { retry: true });
});

test("Host can pass a manifest path with spaces as argv without shell interpolation", async t => {
  const args = ["D:\\Project Files\\my extension\\plugin.json", "--literal=$()&^|", "tiếng Việt"];
  const transport = createProcessBuffer(
    new URL("./process_buffer.worker.mjs", import.meta.url), { args });
  t.after(() => transport.shutdown());
  const result = await transport.invoke({ api: 7 });
  assert.deepEqual(result.args, args);
  assert.equal(transport.pid, result.pid);
  assert.throws(() => createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url),
    { args: ["valid", 42] }), /array of strings/);
});

test("close rejects a running operation, reaps its OS process and permanently disables restart",
  { timeout: 10_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "hh-process-buffer-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const transport = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
    t.after(() => transport.close());
    const startedFile = join(directory, "started");
    const pending = transport.invoke({ api: 6, input: { startedFile } });
    // Establish that the request is already executing inside the child.
    while (!existsSync(startedFile))
      await new Promise(resolve => setTimeout(resolve, 10));
    const pid = transport.pid;
    assert.ok(Number.isSafeInteger(pid) && pid !== process.pid);
    assert.equal(transport.closed, false);
    const closing = transport.close();
    assert.equal(transport.closed, true);
    await assert.rejects(pending, /Extension process buffer is closed/);
    await closing;
    assertProcessGone(pid);
    assert.equal(transport.pid, null);
    assert.strictEqual(transport.shutdown(), closing, "shutdown is idempotent");
    await assert.rejects(transport.invoke({ api: 1 }), /Extension process buffer is closed/);
    assert.equal(transport.pid, null, "invoking after close must never fork a child");
  });

test("shutdown reaps an idle child and closing before first invoke never spawns one", async () => {
  const idle = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
  const { pid } = await idle.invoke({ api: 1 });
  await idle.shutdown();
  assertProcessGone(pid);
  assert.equal(idle.pid, null);
  const unopened = createProcessBuffer(new URL("./process_buffer.worker.mjs", import.meta.url));
  await unopened.close();
  await assert.rejects(unopened.invoke({ api: 1 }), /closed/);
  assert.equal(unopened.pid, null);
});

test("a worker does not outlive its Host when the Host exits without calling close",
  { timeout: 10_000 }, async () => {
    const transportUrl = new URL("../runtime/process_buffer.mjs", import.meta.url).href;
    const workerUrl = new URL("./process_buffer.worker.mjs", import.meta.url).href;
    const script = `
      import { createProcessBuffer } from ${JSON.stringify(transportUrl)};
      const transport = createProcessBuffer(new URL(${JSON.stringify(workerUrl)}));
      const { pid } = await transport.invoke({ api: 1 });
      console.log(pid);
      process.exit(0);
    `;
    const host = spawnSync(process.execPath, ["--input-type=module", "--eval", script],
      { encoding: "utf8" });
    assert.equal(host.status, 0, host.stderr);
    const pid = Number(host.stdout.trim());
    assert.ok(Number.isSafeInteger(pid) && pid !== process.pid);
    // The worker observes the IPC disconnect and exits even though its owner
    // never called close(). This retry is confined to the regression test.
    let gone = false;
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); }
      catch (error) {
        if (error.code === "ESRCH") { gone = true; break; }
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(gone, `Extension worker ${pid} remained alive after its Host exited`);
  });
