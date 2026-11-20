/**
 * Standalone native MCP tunnel controller. It reuses the old ChatGPT Web
 * tunnel ID, but does not import ChatGPT Web, Session V2 or the Desktop app.
 * The native helper reads the legacy Windows Credential Manager record and
 * writes a strictly one-shot, owner-only runtime-key file.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TUNNEL_ID = /^tunnel_[a-f0-9]{32}$/;
const ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

function valid(value, label) {
  if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value))
    throw new Error("Invalid " + label);
  return value;
}

function resolved(parent, candidate) {
  valid(candidate, "configuration path");
  return isAbsolute(candidate) ? resolve(candidate) : resolve(parent, candidate);
}

export function loadTunnelConfig(file = join(ROOT, "tunnel.toml")) {
  const path = resolve(file);
  const parsed = parseToml(readFileSync(path, "utf8"));
  const tunnel = parsed.tunnel;
  if (!tunnel || typeof tunnel !== "object" || Array.isArray(tunnel))
    throw new Error("Expected [tunnel] in native-mcp/tunnel.toml");
  const tunnelId = valid(tunnel.tunnel_id, "tunnel.tunnel_id");
  if (!TUNNEL_ID.test(tunnelId))
    throw new Error("tunnel.tunnel_id must be tunnel_ followed by 32 lowercase hex digits");
  const credentialSignature = valid(tunnel.credential_signature, "tunnel.credential_signature");
  const sourceAlias = tunnel.source_alias === undefined ? undefined :
    valid(tunnel.source_alias, "tunnel.source_alias");
  const alias = valid(tunnel.alias, "tunnel.alias");
  if (!ALIAS.test(alias) || sourceAlias !== undefined &&
      (!ALIAS.test(sourceAlias) || sourceAlias === alias))
    throw new Error("Tunnel aliases must be distinct, simple local names");
  const serverConfig = resolved(dirname(path), tunnel.server_config ?? "config.toml");
  const credentialHelper = resolved(dirname(path), tunnel.credential_helper ?? "native-mcp-tunnel-secret.exe");
  const server = parseToml(readFileSync(serverConfig, "utf8")).server;
  if (!server || server.transport !== "stdio")
    throw new Error("Tunnel startup requires server.transport = 'stdio'");
  const node = resolved(dirname(serverConfig), server.node ?? process.execPath);
  const script = join(ROOT, "src", "server.public.ts");
  const tunnelClient = join(homedir(), ".homegrowh", "chatgpt-web", "browser-profile",
    "bin", process.platform === "win32" ? "tunnel-client.exe" : "tunnel-client");
  const profileDir = join(homedir(), ".homegrowh", "native-mcp", "tunnel");
  return { path, tunnelId, credentialSignature, sourceAlias, alias, serverConfig, credentialHelper, node, script,
    tunnelClient, profileDir };
}

function run(executable, args, env) {
  const result = spawnSync(executable, args, {
    encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  // Deliberately do not relay stderr/stdout from failure paths: native tunnel
  // runtime diagnostics can contain credentials, configuration or key paths.
  if (result.error || result.status !== 0)
    throw new Error(basename(executable) + " " + args[0] + " failed (exit " +
      (result.status ?? "unknown") + ")");
  return result.stdout;
}

export function tunnelClient(config) {
  const call = (args, env) => run(config.tunnelClient, ["runtimes", ...args, "--json"], env);
  return {
    list() {
      const result = JSON.parse(call(["list"]));
      if (!Array.isArray(result.aliases)) throw new Error("Invalid tunnel runtime alias list");
      return result.aliases;
    },
    status(alias) {
      const info = JSON.parse(call(["status", alias]));
      return { running: info.process_running === true, healthy: info.healthy === true,
        ready: info.ready === true };
    },
    stop(alias) { call(["stop", alias]); },
    connect(tunnelId, keyFile) {
      call(["connect", "--alias", config.alias, "--profile", config.alias,
        "--profile-dir", config.profileDir, "--tunnel-client-bin", config.tunnelClient,
        "--tunnel-id", tunnelId, "--runtime-api-key", "file:" + keyFile,
        "--mcp-command", buildMcpCommand(config)],
      { MCP_STDIO_SEND_INITIALIZED_NOTIFICATION: "true" });
    },
  };
}

export function buildMcpCommand(config) {
  const quote = path => JSON.stringify(valid(path, "MCP subprocess argument"));
  return [quote(config.node), quote(config.script), "--config", quote(config.serverConfig)].join(" ");
}

/** The only credential file is created by the lib/secrets native helper. */
async function withExistingKey(config, use) {
  if (!existsSync(config.credentialHelper))
    throw new Error("Native tunnel credential helper is missing; build native_mcp_tunnel_secret");
  const dir = await mkdtemp(join(tmpdir(), "hh-native-tunnel-"));
  const keyFile = join(dir, "one-shot-key");
  try {
    const savedId = run(config.credentialHelper,
      [config.credentialSignature, config.tunnelId, keyFile]).trim();
    if (savedId !== config.tunnelId || !existsSync(keyFile))
      throw new Error("Invalid saved tunnel identity or missing one-shot key file");
    return await use({ savedId, keyFile });
  } finally {
    await rm(dir, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * Validate before stopping the previous bridge. Never connect two live
 * runtimes to the same tunnel ID or create a new tunnel implicitly.
 */
export async function startTunnel(config, deps = {}) {
  const client = deps.client ?? tunnelClient(config);
  const key = deps.withKey ?? (use => withExistingKey(config, use));
  if (!existsSync(config.tunnelClient) && !deps.client)
    throw new Error("Existing OpenAI tunnel-client was not installed");
  if (!existsSync(config.node)) throw new Error("Configured Node executable is missing");
  if (!existsSync(config.script) || !existsSync(config.serverConfig))
    throw new Error("Native MCP stdio server files are missing");
  if (!existsSync(resolve(dirname(config.serverConfig), "native-mcp-runner.exe")))
    throw new Error("Native MCP runner is missing; build native_mcp_runner first");
  const aliases = client.list();
  const source = config.sourceAlias ? aliases.find(x => x?.alias === config.sourceAlias) : undefined;
  if (source && source.tunnel_id !== config.tunnelId)
    throw new Error("Configured tunnel ID differs from ChatGPT Web alias");
  const tunnelId = config.tunnelId;
  const destination = aliases.find(x => x?.alias === config.alias);
  if (destination && destination.tunnel_id !== tunnelId)
    throw new Error("Native MCP alias points to a different tunnel ID");
  for (const other of aliases) {
    if (other?.tunnel_id !== tunnelId ||
      other.alias === config.sourceAlias || other.alias === config.alias) continue;
    if (client.status(other.alias).running)
      throw new Error("Another runtime is already using the target tunnel ID");
  }
  const sourceState = source ? client.status(config.sourceAlias) : { running: false };
  const nativeState = destination ? client.status(config.alias) : null;
  if (nativeState?.running) {
    if (!nativeState.healthy || !nativeState.ready || sourceState.running)
      throw new Error("Tunnel runtime collision or unready native MCP; refusing to replace it");
    return { alias: config.alias, tunnelId, connected: true, unchanged: true,
      chatgptWebDisconnected: true };
  }
  if (sourceState.running && (!sourceState.healthy || !sourceState.ready))
    throw new Error("ChatGPT Web tunnel is running but unhealthy; refusing automatic replacement");
  return key(async ({ savedId, keyFile }) => {
    if (savedId !== tunnelId)
      throw new Error("Stored runtime key belongs to a different tunnel ID");
    if (sourceState.running) {
      client.stop(config.sourceAlias);
      if (client.status(config.sourceAlias).running)
        throw new Error("ChatGPT Web runtime did not stop; native MCP was not started");
    }
    await mkdir(config.profileDir, { recursive: true, mode: 0o700 });
    client.connect(tunnelId, keyFile);
    const ready = client.status(config.alias);
    if (!ready.running || !ready.healthy || !ready.ready)
      throw new Error("Native MCP tunnel is not healthy/ready after connect");
    return { alias: config.alias, tunnelId, connected: true, unchanged: false,
      chatgptWebDisconnected: true };
  });
}

export function statusTunnel(config, client) {
  // An injected transport owns its availability; production still checks the
  // installed client before constructing the real subprocess transport.
  if (!client && !existsSync(config.tunnelClient)) return { installed: false, connected: false };
  client ??= tunnelClient(config);
  const aliases = client.list();
  const source = config.sourceAlias ? aliases.find(x => x?.alias === config.sourceAlias) : undefined;
  const native = aliases.find(x => x?.alias === config.alias);
  const oldState = source ? client.status(config.sourceAlias) : { running: false };
  const idMatches = native?.tunnel_id === config.tunnelId;
  const newState = native && idMatches ? client.status(config.alias) : { running: false };
  return { installed: true, tunnelIdReused: idMatches && (!source || source.tunnel_id === config.tunnelId),
    chatgptWebRunning: oldState.running, nativeMcpRunning: newState.running,
    connected: idMatches && newState.running && newState.healthy && newState.ready,
    alias: config.alias };
}

export function stopTunnel(config, client = tunnelClient(config)) {
  const aliases = client.list();
  const destination = aliases.find(x => x?.alias === config.alias);
  if (!destination)
    return { stopped: true, unchanged: true };
  if (destination.tunnel_id !== config.tunnelId)
    throw new Error("Native MCP alias points to a different tunnel ID");
  const state = client.status(config.alias);
  if (!state.running) return { stopped: true, unchanged: true };
  client.stop(config.alias);
  if (client.status(config.alias).running)
    throw new Error("Native MCP tunnel runtime did not stop");
  return { stopped: true, unchanged: false };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    const command = process.argv[2] ?? "status";
    const index = process.argv.indexOf("--config");
    const config = loadTunnelConfig(index >= 0 ? process.argv[index + 1] : undefined);
    if (command === "start" || command === "connect")
      console.log(JSON.stringify(await startTunnel(config), null, 2));
    else if (command === "status") console.log(JSON.stringify(statusTunnel(config), null, 2));
    else if (command === "stop" || command === "disconnect")
      console.log(JSON.stringify(stopTunnel(config), null, 2));
    else throw new Error("Usage: tunnel.ts start|status|stop [--config path-to-tunnel.toml]");
  })().catch(error => {
    console.error("Native MCP tunnel:", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  });
}
