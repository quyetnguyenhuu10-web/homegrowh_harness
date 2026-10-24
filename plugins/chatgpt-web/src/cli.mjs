import { spawn } from "node:child_process";
import { plugin } from "./index.mjs";
import { createEngine } from "./engine.mjs";
import { ENGINE_PATH, PROFILE_PATH, runtime, verifySource } from "./prepare.mjs";

const manage = process.argv.includes("--managed-engine");
let owned = null;
let closed = false;
async function waitEngine() {
  const engine = createEngine();
  if (!manage) return engine.health();
  try { return await engine.health(); }
  catch { /* Engine must be explicitly launched below, never an OAuth fallback. */ }
  await verifySource();
  const { bun, env } = runtime();
  owned = spawn(bun, ["src/cli.ts", "serve", "--home", PROFILE_PATH], {
    cwd: ENGINE_PATH, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  owned.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-1500); });
  owned.stdout.resume();
  const ended = new Promise((_, reject) => {
    owned.once("error", reject);
    owned.once("exit", (code, signal) => reject(new Error(`ChatGPT Web engine exited before ready (${code ?? signal}): ${stderr}`)));
  });
  const ready = (async () => {
    for (let i = 0; i < 30; i++) {
      try { return await engine.health(); }
      catch { await new Promise(resolveWait => setTimeout(resolveWait, 250)); }
    }
    throw new Error("ChatGPT Web engine did not become ready");
  })();
  return Promise.race([ready, ended]);
}

async function shutdown(code = 0) {
  if (closed) return;
  closed = true;
  const stopped = await plugin.invoke({ api: 4, input: {} });
  if (stopped.error) console.error("ChatGPT Web proxy shutdown error:", stopped.error.message);
  if (owned?.exitCode === null) owned.kill();
  process.exitCode = code;
}
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

try {
  await waitEngine();
  const start = await plugin.invoke({ api: 1, input: { enable_mcp_relay: process.argv.includes("--mcp-relay") } });
  if (start.error) throw new Error(start.error.message);
  console.log("ChatGPT Web bridge active:", start.value.endpoint);
  console.log("Harness credential: chatgpt-web/local");
  console.log("MCP relay:", start.value.mcp_relay ? "enabled" : "disabled");
  console.log("Upstream mode:", start.value.upstream.mode,
    "(browser-only: no local tools; Full: requires authenticated MCP connector)");
} catch (error) {
  console.error("ChatGPT Web provider startup failed:", error.message);
  await shutdown(1);
}
