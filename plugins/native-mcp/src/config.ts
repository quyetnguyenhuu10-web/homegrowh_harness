import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, parse as parsePath, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
const MODES = new Set(["workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask"]);
const DEFAULT_PROTOCOL = "2025-11-25";

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireCondition(condition, message) {
  if (!condition) throw new TypeError(message);
}
function nonempty(value) { return typeof value === "string" && !!value.trim() && !value.includes("\0"); }
export function existingDirectory(raw, label) {
  requireCondition(nonempty(raw), label + " must be a directory");
  const path = realpathSync(raw);
  requireCondition(statSync(path).isDirectory() && path !== parsePath(path).root,
    label + " must be an existing non-root directory");
  return path;
}
function resolvedPath(configFile, value, fallback) {
  const raw = value ?? fallback;
  requireCondition(nonempty(raw), "Missing configuration path");
  return resolve(dirname(configFile), raw);
}
function timeout(value, label) {
  requireCondition(Number.isInteger(value) && value >= 1000 && value <= 420000,
    label + " must be an integer from 1000 to 420000");
  return value;
}

export function loadConfig(file) {
  const configFile = resolve(file);
  const parsed = parseToml(readFileSync(configFile, "utf8"));
  requireCondition(object(parsed.server) && object(parsed.permissions), "Expected [server] and [permissions]");
  const server = parsed.server;
  const policy = parsed.permissions;
  const workspace = existingDirectory(resolvedPath(configFile, server.workspace), "server.workspace");
  const mode = policy.mode ?? "workspace_rw_deny";
  requireCondition(MODES.has(mode), "Invalid permissions.mode");
  requireCondition(typeof (policy.read_only ?? false) === "boolean", "Invalid permissions.read_only");
  const network = policy.network_access ?? "none";
  requireCondition(["none", "internet_client"].includes(network), "Invalid network_access");
  const hostLoopback = policy.host_loopback ?? false;
  requireCondition(typeof hostLoopback === "boolean", "Invalid host_loopback");
  const readRoots = policy.read_execute_roots ?? ["C:/", "D:/"];
  requireCondition(Array.isArray(readRoots) && readRoots.length > 0 &&
    readRoots.every(x => nonempty(x) && isAbsolute(x)), "Invalid read_execute_roots");
  const nativeRunner = resolvedPath(configFile, server.native_runner, "native-mcp-runner.exe");
  const computerExecutable = resolvedPath(configFile, server.computer_executable, "native-mcp-computer.exe");
  const node = resolvedPath(configFile, server.node, process.execPath);
  const toolHost = resolvedPath(configFile, server.tool_host,
    "../../executable/tool_runtime_tools/src/_runtime/tool_host_operation.public.js");
  // The PSEC native terminal launcher must live OUTSIDE any writable workspace.
  // The public Account Sandbox verifies this again at launch time.
  const terminalLauncher = server.native_terminal_launcher
    ? resolvedPath(configFile, server.native_terminal_launcher)
    : process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA, "Programs/Homegrowh Harness/bin/homegrowth_harness.exe")
      : "";
  const timeoutMs = timeout(server.timeout_ms ?? 30000, "server.timeout_ms");
  const transport = server.transport ?? "stdio";
  requireCondition(transport === "stdio" || transport === "http", "Invalid server.transport");
  const httpPort = server.http_port ?? 20138;
  requireCondition(Number.isInteger(httpPort) && httpPort >= 0 && httpPort <= 65535,
    "Invalid server.http_port");
  requireCondition(parsed.mcpServers === undefined || object(parsed.mcpServers),
    "mcpServers must be a TOML table");
  const downstream = new Map();
  for (const [id, raw] of Object.entries(parsed.mcpServers ?? {})) {
    requireCondition(/^[a-zA-Z0-9_-]{1,80}$/.test(id) && object(raw), "Invalid downstream MCP identifier");
    const type = raw.type;
    requireCondition(type === "stdio" || type === "http", "Invalid downstream MCP transport: " + id);
    requireCondition(typeof (raw.connected ?? true) === "boolean", "Invalid connected: " + id);
    const protocolVersion = raw.protocol_version ?? DEFAULT_PROTOCOL;
    requireCondition(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(protocolVersion),
      "Invalid MCP protocol_version: " + id);
    const peer = { id, type, connected: raw.connected ?? true, protocolVersion,
      name: nonempty(raw.name) ? raw.name : id,
      timeoutMs: timeout(raw.timeout_ms ?? timeoutMs, id + ".timeout_ms") };
    if (type === "stdio") {
      requireCondition(nonempty(raw.command), "Missing downstream MCP command: " + id);
      requireCondition(raw.args === undefined || Array.isArray(raw.args) &&
        raw.args.every(x => typeof x === "string"), "Invalid MCP args: " + id);
      requireCondition(raw.env === undefined || object(raw.env) &&
        Object.values(raw.env).every(x => typeof x === "string"), "Invalid MCP env: " + id);
      // Configuration-specified cwd is not an extra write grant.
      peer.command = raw.command;
      peer.args = raw.args ?? [];
      peer.cwd = raw.cwd ? existingDirectory(resolvedPath(configFile, raw.cwd), id + ".cwd") : workspace;
      peer.env = raw.env ?? {};
    } else {
      requireCondition(nonempty(raw.url), "Missing downstream MCP URL: " + id);
      const url = new URL(raw.url);
      requireCondition(url.protocol === "https:" || url.protocol === "http:" &&
        hostLoopback && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
        "HTTP MCP needs HTTPS or explicitly enabled host loopback: " + id);
      requireCondition(raw.headers === undefined || object(raw.headers) &&
        Object.values(raw.headers).every(x => typeof x === "string"), "Invalid MCP headers: " + id);
      peer.url = url.toString();
      peer.headers = raw.headers ?? {};
    }
    downstream.set(id, peer);
  }
  return { configFile, workspace, name: server.name ?? "homegrowh-native-mcp",
    nativeRunner, computerExecutable, node, toolHost, terminalLauncher, timeoutMs, readRoots, downstream, transport, httpPort,
    permissions: { mode, readOnly: policy.read_only === true || mode === "workspace_ro_ask",
      network, hostLoopback } };
}
