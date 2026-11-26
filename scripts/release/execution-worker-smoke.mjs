// Test-only protocol driver for the packaged Rust-owned execution port.
// It is not copied into releases and is never a production Host fallback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

export async function openExecutionSmoke({ executable, worker, manifest, cwd, environment = process.env, electron = false }) {
  const grant = randomBytes(32).toString("hex");
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  let socket, lines, child, exited, closed = false;
  let resolveSocket;
  const connection = new Promise(resolve => { resolveSocket = resolve; });
  server.on("connection", incoming => {
    if (socket) { incoming.destroy(); return; }
    socket = incoming;
    socket.on("error", () => {});
    lines = createInterface({ input: socket, crlfDelay: Infinity });
    resolveSocket(lines[Symbol.asyncIterator]());
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    socket?.destroy(); lines?.close();
    server.close();
    if (child) {
      const timer = setTimeout(() => child.kill(), 3000);
      try { await exited; } finally { clearTimeout(timer); }
    }
  };
  const deadline = (promise, message) => {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), 15000); }),
      exited.then(result => { throw Error(`Execution worker exited: ${JSON.stringify(result)}`); })]).finally(() => clearTimeout(timer));
  };
  try {
    const env = { ...environment, HH_PLUGIN_EXECUTION_GRANT: grant, NODE_PATH: "" };
    delete env.ELECTRON_RUN_AS_NODE;
    if (electron) env.ELECTRON_RUN_AS_NODE = "1";
    child = spawn(executable, [worker, manifest, "serial", String(server.address().port)],
      { cwd, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
    exited = new Promise(resolve => {
      child.once("error", cause => resolve({ error: cause.message }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const incoming = await deadline(connection, "Execution worker connection deadline");
    const receive = async () => {
      const result = await deadline(incoming.next(), "Execution worker reply deadline");
      assert.equal(result.done, false, "Execution worker disconnected");
      return JSON.parse(result.value);
    };
    const ready = await receive();
    assert.equal(ready.type, "ready");
    assert.equal(ready.grant, grant);
    assert.equal(ready.result.error, null, JSON.stringify(ready.result.error));
    return { manifest: ready.result.value, close, async invoke(api, input = {}) {
      const id = randomUUID();
      socket.write(JSON.stringify({ type: "invoke", id, api, input }) + "\n");
      const reply = await receive();
      assert.equal(reply.type, "reply"); assert.equal(reply.id, id);
      return reply.result;
    } };
  } catch (cause) { await close(); throw cause; }
}
