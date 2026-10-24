import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_PATH, PROFILE_PATH, runtime, verifySource } from "./prepare.mjs";
import { withTunnelSecretFile } from "./secret-runtime.mjs";
import { installedExecutable } from "../../../scripts/runtime-install.mjs";

const BIN = join(PROFILE_PATH, "bin", process.platform === "win32" ? "tunnel-client.exe" : "tunnel-client");
const PROFILE_DIR = join(PROFILE_PATH, "harness-mcp-tunnel");
const ALIAS = "homegrowh-harness-web";
const PINNED_NODE = installedExecutable("node/node.exe");
export const nodeRuntime = () => {
  if (process.platform === "win32" && existsSync(PINNED_NODE)) return PINNED_NODE;
  if (/electron(?:\.exe)?$/i.test(process.execPath))
    throw Error("Pinned Node executable is required when the extension runs inside Electron");
  return process.execPath;
};

function run(exe, args, { cwd, env } = {}) {
  const result = spawnSync(exe, args, {
    cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    // Avoid printing full tunnel stderr/stdout, which may contain credentials.
    throw new Error(`${basename(exe)} ${args[0]} failed (exit ${result.status ?? "unknown"})`);
  }
  return result.stdout;
}

export function tunnelCommand(nodePath = nodeRuntime(), scriptPath = fileURLToPath(new URL("./mcp-stdio.mjs", import.meta.url))) {
  const quote = s => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  if ([nodePath, scriptPath].some(s => /[\r\n]/.test(s))) throw new Error("Unsafe MCP command path");
  return [quote(nodePath), quote(scriptPath)].join(" ");
}

export async function installTunnel() {
  await verifySource();
  const { bun, env } = runtime();
  // Calls the pinned upstream installTunnelClient() that verifies SHA256 of both
  // official release archive and the binary. NO Codex setup or route changes.
  const code = `import {installTunnelClient} from './src/tunnel.ts';const path=await installTunnelClient();console.log(path);`;
  const installed = run(bun, ["-e", code], { cwd: ENGINE_PATH, env }).trim();
  if (installed !== BIN || !existsSync(BIN)) throw new Error("Pinned OpenAI tunnel binary was not installed at the expected private path");
  return installed;
}

export async function connectTunnel({ tunnelId, runtimeKeyFile } = {}) {
  if (!/^tunnel_[a-f0-9]{32}$/.test(tunnelId ?? "")) throw new Error("Tunnel ID must be tunnel_ followed by 32 lowercase hex digits");
  if (!runtimeKeyFile || !existsSync(runtimeKeyFile)) throw new Error("Existing OpenAI tunnel runtime-key file required; do not pass key text on command line");
  if (!existsSync(BIN)) throw new Error("Install the pinned tunnel-client first: node plugins/chatgpt-web/src/tunnel.mjs install");
  const aliases = JSON.parse(run(BIN, ["runtimes", "list", "--json"])).aliases ?? [];
  for (const entry of aliases) {
    if (entry?.tunnel_id !== tunnelId || entry?.alias === ALIAS) continue;
    const status = JSON.parse(run(BIN, ["runtimes", "status", entry.alias, "--json"]));
    if (status?.process_running || status?.healthy) {
      throw new Error("The selected tunnel ID is already running under another local alias; refusing concurrent stdio runtimes");
    }
  }
  await mkdir(PROFILE_DIR, { recursive: true, mode: 0o700 });
  const keyFileSize = statSync(runtimeKeyFile).size;
  if (keyFileSize < 16 || keyFileSize > 65536)
    throw new Error("Tunnel runtime-key file has invalid length");
  const args = ["runtimes", "connect", "--alias", ALIAS, "--profile", ALIAS,
    "--profile-dir", PROFILE_DIR, "--tunnel-client-bin", BIN, "--tunnel-id", tunnelId,
    "--runtime-api-key", `file:${runtimeKeyFile}`, "--mcp-command", tunnelCommand(), "--json"];
  run(BIN, args, {
    env: { ...process.env, MCP_STDIO_SEND_INITIALIZED_NOTIFICATION: "true" } });
  return { alias: ALIAS, profileDir: PROFILE_DIR, command: "node plugins/chatgpt-web/src/mcp-stdio.mjs" };
}

export function tunnelStatus() {
  if (!existsSync(BIN)) return { installed: false, connected: false };
  const stdout = run(BIN, ["runtimes", "status", ALIAS, "--json"]);
  let parsed;
  try { parsed = JSON.parse(stdout); }
  catch { throw new Error("Invalid OpenAI tunnel-client runtime status"); }
  return { installed: true, alias: ALIAS, process_running: parsed.process_running === true,
    healthy: parsed.healthy === true, ready: parsed.ready === true };
}
export function tunnelClientInstalled() { return existsSync(BIN); }

export function stopTunnel() {
  if (!existsSync(BIN)) return;
  run(BIN, ["runtimes", "stop", ALIAS, "--json"]);
}

export function getTunnelId() {
  if (!existsSync(BIN)) throw new Error("Tunnel-client is not installed");
  const list = JSON.parse(run(BIN, ["runtimes", "list", "--json"]));
  const entry = (list.aliases ?? []).find(item => item?.alias === ALIAS);
  if (!entry || !/^tunnel_[a-f0-9]{32}$/.test(entry.tunnel_id ?? "")) {
    throw new Error("Homegrowh Harness tunnel is not connected");
  }
  return entry.tunnel_id;
}

/** Resume only the existing plugin-owned tunnel. Never create an ID or
 * replace an active runtime; the saved runtime-key file stays private. */
export async function resumeTunnel(tunnelId) {
  if (!/^tunnel_[a-f0-9]{32}$/.test(tunnelId ?? "")) throw new Error("Invalid saved tunnel ID");
  if (getTunnelId() !== tunnelId) throw new Error("Configured tunnel ID differs from the existing runtime alias");
  const status = tunnelStatus();
  if (status.process_running && status.healthy && status.ready) return status;
  if (status.process_running) throw new Error("Tunnel process is running but not ready; refusing to replace it");
  await withTunnelSecretFile(runtimeKeyFile => connectTunnel({ tunnelId, runtimeKeyFile }));
  const resumed = tunnelStatus();
  if (!resumed.process_running || !resumed.healthy || !resumed.ready)
    throw new Error("Resumed tunnel did not become ready");
  return resumed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  (async () => {
    if (action === "install") console.log("Pinned tunnel-client installed:", await installTunnel());
    else if (action === "connect") {
      const tunnelId = process.argv[3];
      const runtimeKeyFile = process.argv[4];
      console.log("MCP tunnel:", await connectTunnel({ tunnelId, runtimeKeyFile }));
    } else if (action === "status") console.log(JSON.stringify(tunnelStatus(), null, 2));
    else if (action === "id") console.log(getTunnelId());
    else if (action === "resume") console.log(JSON.stringify(await resumeTunnel(process.argv[3])));
    else if (action === "stop") { stopTunnel(); console.log("MCP tunnel stop requested"); }
    else throw new Error("Usage: tunnel.mjs install|connect <tunnel_id> <runtime_key_file>|resume <tunnel_id>|status|id|stop");
  })().catch(error => { console.error("ChatGPT Web tunnel:", error.message); process.exitCode = 1; });
}
