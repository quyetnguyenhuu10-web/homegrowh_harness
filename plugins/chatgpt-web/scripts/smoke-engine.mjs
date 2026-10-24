import { spawn } from "node:child_process";
import { plugin } from "../src/index.mjs";
import { createEngine } from "../src/engine.mjs";
import { readProxyKey } from "../src/credential.mjs";
import { ENGINE_PATH, PROFILE_PATH, runtime, verifySource } from "../src/prepare.mjs";

// Real engine, real local key, real HTTP listener; no ChatGPT account traffic.
await verifySource();
const engine = createEngine();
let child = null;
try {
  try { await engine.health(); }
  catch {
    const { bun, env } = runtime();
    child = spawn(bun, ["src/cli.ts", "serve", "--home", PROFILE_PATH], {
      cwd: ENGINE_PATH, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.resume();
    child.stderr.resume();
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { await engine.health(); ready = true; break; }
      catch { await new Promise(resolveWait => setTimeout(resolveWait, 250)); }
    }
    if (!ready) throw new Error("Real ChatGPT Web engine failed to boot");
  }
  const start = await plugin.invoke({ api: 1, input: { port: 0 } });
  if (start.error) throw new Error(start.error.message);
  const endpoint = start.value.endpoint;
  const key = readProxyKey();
  const noAuth = await fetch(endpoint, { method: "POST", body: "{}" });
  if (noAuth.status !== 401) throw new Error("Local credential gate failed");
  const native = await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, input: "Hello" }) });
  if (native.status !== 400) throw new Error("Non-web request reached native Codex passthrough");
  console.log(JSON.stringify({ result: "PASS", upstream: start.value.upstream,
    authenticated_local_proxy: true, codex_passthrough_blocked: true }));
} finally {
  const stop = await plugin.invoke({ api: 4, input: {} });
  if (stop.error) console.error("Provider close failed:", stop.error.message);
  if (child?.exitCode === null) child.kill();
}
