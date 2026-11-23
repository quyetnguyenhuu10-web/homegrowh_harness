import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { ComputerUse } from "./computer_use.ts";
import { forTool as modelTextForTool, forExecute as modelTextForExecute,
  withoutImageBytes } from "./model_text.shared_leaf.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { loadConfig, existingDirectory } from "./config.ts";
export { loadConfig } from "./config.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const IMAGE_PATTERN = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const DEFAULT_PROTOCOL = "2025-11-25";
const MAX_WIRE_BYTES = 16 * 1024 * 1024;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_CATALOG_PAGES = 256;
const HOST_TOOLS = [
  { name: "ToolCatalog", description: "Look up available native tool schemas and connected downstream MCP tools. This is discovery only and grants no permissions.",
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
      action: { type: "string", enum: ["list_native", "native", "list_mcp", "mcp"] },
      group: { type: "string" },
      servers: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } },
    } } },
  { name: "Execute", description: "Dispatch 1 to 64 native or connected MCP tools. A required top-level statusMessage tells the user what you are doing. Reuse the EXACT SAME statusMessage across Execute batches that continue the same activity: identical statuses are grouped in the UI, and you must not invent different wording per batch. Change it only when the activity changes. No status grants permissions. Use original tool arguments in calls[].data; each child has its own id; MCP tools are namespaced by server.",
    inputSchema: { type: "object", additionalProperties: false, required: ["statusMessage", "calls"], properties: {
      statusMessage: { type: "string", minLength: 1, maxLength: 500, pattern: "\\S",
        description: "Brief user-facing description of what you are doing now. REUSE EXACTLY THE SAME statusMessage for consecutive Execute batches continuing the SAME activity; the UI merges identical statuses. Do not invent rephrasings for each tool batch. Only change it when the activity changes. This is display-only, not an authorization, and never passed to child tools." },
      calls: { type: "array", minItems: 1, maxItems: 64, items: { type: "object",
        additionalProperties: false, required: ["id", "tool", "data"], properties: {
          id: { type: "string", minLength: 1 }, tool: { type: "string", minLength: 1 },
          data: { type: "object" },
        } } },
    } } },
];
const validator = new Ajv2020({ allErrors: true, strict: false });

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireCondition(condition, message) {
  if (!condition) throw new TypeError(message);
}
function nonempty(value) { return typeof value === "string" && !!value.trim() && !value.includes("\0"); }

function errorObject(operation, cause, type = "execution_error") {
  if (cause && object(cause) && ["source", "operation", "type", "message", "data", "causes"]
    .every(key => Object.hasOwn(cause, key))) return cause;
  return { source: "native_mcp", operation, type,
    message: cause instanceof Error ? cause.message : String(cause),
    data: [], causes: [] };
}
function rpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }
function toolError(message) {
  return { content: [{ type: "text", text: String(message) }], isError: true };
}
function toolText(value) { return { content: [{ type: "text", text: JSON.stringify(value) }] }; }
export function mcpContent(parts) {
  if (!Array.isArray(parts)) return [{ type: "text", text: String(parts) }];
  return parts.map(part => {
    if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string")
      return { type: "image", data: part.data, mimeType: part.mimeType };
    if (part?.type === "input_image" || part?.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const match = IMAGE_PATTERN.exec(url ?? "");
      requireCondition(match && match[2].length % 4 === 0, "Invalid image result payload");
      return { type: "image", mimeType: match[1], data: match[2] };
    }
    if (part?.type === "text" || part?.type === "input_text")
      return { type: "text", text: part.text };
    throw new TypeError("Unsupported native tool-result content type");
  });
}

async function runSandbox(config, spec, spawnFn = spawn) {
  requireCondition(existsSync(config.nativeRunner), "Native account_sandbox runner is missing; build plugins/native-mcp/native");
  const child = spawnFn(config.nativeRunner, [], { cwd: config.workspace,
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const chunks = [], errors = [];
  let stdoutBytes = 0, stderrBytes = 0;
  const result = await new Promise((resolvePromise, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Sandbox process timed out"));
    }, Math.min((spec.timeout_ms ?? config.timeoutMs) + 10000, 430000));
    timer.unref?.();
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolvePromise(value);
    }
    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_WIRE_BYTES) {
        child.kill(); finish(new Error("Sandbox output exceeded 16 MiB"));
      } else chunks.push(chunk);
    });
    child.stderr.on("data", chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes > 64 * 1024) {
        child.kill(); finish(new Error("Sandbox diagnostics exceeded 64 KiB"));
      } else errors.push(chunk);
    });
    child.once("error", err => finish(err));
    child.once("close", code => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const parsed = JSON.parse(raw);
        if (code !== 0 && parsed.ok !== false)
          throw new Error("Sandbox runner exited " + code + ": " + Buffer.concat(errors).toString("utf8"));
        finish(null, parsed);
      } catch (err) { finish(err); }
    });
    child.stdin.end(JSON.stringify(spec) + "\n");
  });
  if (!result.ok) throw errorObject("run_sandbox", result.error ?? result.stderr ?? "Sandbox failure");
  return result;
}

class Peer {
  constructor(spec, config, sendOuter, spawnFn = spawn) {
    this.spec = spec;
    this.config = config;
    this.sendOuter = sendOuter;
    this.spawnFn = spawnFn;
    this.id = 0;
    this.pending = new Map();
    this.tools = new Map();
    this.buffer = "";
    this.active = false;
    this.child = null;
  }
  start() {
    requireCondition(existsSync(this.config.nativeRunner), "Native PSEC runner is missing");
    const command = this.spec.type === "http" ? this.config.node : this.spec.command;
    const args = this.spec.type === "http"
      ? [fileURLToPath(new URL("./http_peer.worker.ts", import.meta.url))]
      : this.spec.args;
    const request = { kind: "bridge", workspace: this.config.workspace,
      executable: command, args, cwd: this.spec.cwd ?? this.config.workspace,
      read_only: this.config.permissions.readOnly, read_roots: this.config.readRoots,
      grants: [], env: this.spec.env ?? {}, network: this.config.permissions.network,
      host_loopback: this.config.permissions.hostLoopback, timeout_ms: 420000 };
    const child = this.spawnFn(this.config.nativeRunner, [], {
      cwd: this.config.workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    this.active = true;
    child.stdout.on("data", chunk => {
      this.buffer += chunk.toString("utf8");
      if (Buffer.byteLength(this.buffer) > MAX_WIRE_BYTES) {
        this.close(new Error("Downstream MCP output exceeds limit")); return;
      }
      let index;
      while ((index = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        try { this.onMessage(JSON.parse(line)); }
        catch (cause) { this.close(new Error("Malformed downstream MCP line: " + String(cause))); }
      }
    });
    const errors = [];
    child.stderr.on("data", chunk => { if (errors.length < 8) errors.push(chunk.toString("utf8").slice(0,1024)); });
    child.once("error", cause => this.close(cause));
    child.once("close", code => this.close(new Error(
      "Downstream MCP " + this.spec.id + " exited (" + code + "): " + errors.join("").slice(0,1000))));
    child.stdin.write(JSON.stringify(request) + "\n");
    if (this.spec.type === "http")
      child.stdin.write(JSON.stringify({ $transport: { url: this.spec.url, headers: this.spec.headers,
        protocolVersion: this.spec.protocolVersion, timeoutMs: this.spec.timeoutMs } }) + "\n");
  }
  onMessage(message) {
    if (message?.id !== undefined && !message?.method) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? "MCP RPC failed"));
      else pending.resolve(message.result);
      return;
    }
    if (message?.method && message.id !== undefined) {
      // A child may request client capabilities; forward only to the actual
      // MCP host. In particular never fabricate approval or sampling results.
      this.sendOuter({ jsonrpc: "2.0", id: message.id,
        method: message.method, params: message.params }, this);
    }
  }
  send(packet) {
    if (!this.active || !this.child?.stdin.writable)
      throw new Error("Downstream MCP is not connected: " + this.spec.id);
    this.child.stdin.write(JSON.stringify(packet) + "\n");
  }
  request(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error("Downstream MCP timed out: " + this.spec.id + " / " + method));
      }, this.spec.timeoutMs);
      timer.unref?.();
      this.pending.set(String(id), { resolve: resolvePromise, reject, timer });
      try { this.send({ jsonrpc: "2.0", id, method, params }); }
      catch (err) { clearTimeout(timer); this.pending.delete(String(id)); reject(err); }
    });
  }
  async initialize() {
    this.start();
    const result = await this.request("initialize", { protocolVersion: this.spec.protocolVersion,
      capabilities: {}, clientInfo: { name: "homegrowh-native-mcp", version: "0.1.0" } });
    requireCondition(result?.protocolVersion && object(result?.capabilities),
      "Downstream MCP sent an invalid initialize response: " + this.spec.id);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const cursors = new Set();
    let bytes = 0;
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      const cursor = page === 0 ? undefined : this.nextCursor;
      const response = await this.request("tools/list", cursor ? { cursor } : {});
      requireCondition(Array.isArray(response?.tools), "Invalid downstream MCP tool catalog");
      bytes += Buffer.byteLength(JSON.stringify(response.tools));
      requireCondition(bytes <= MAX_CATALOG_BYTES, "Downstream MCP catalog exceeds 8 MiB");
      for (const entry of response.tools) {
        requireCondition(nonempty(entry?.name) && object(entry?.inputSchema),
          "Invalid downstream MCP tool definition");
        requireCondition(!this.tools.has(entry.name), "Duplicate downstream MCP tool name");
        this.tools.set(entry.name, entry);
      }
      if (!response.nextCursor) return this;
      requireCondition(typeof response.nextCursor === "string" && !cursors.has(response.nextCursor),
        "Repeated or invalid downstream MCP cursor");
      cursors.add(response.nextCursor);
      this.nextCursor = response.nextCursor;
    }
    throw new Error("Downstream MCP catalog exceeded 256 pages");
  }
  close(cause = new Error("MCP peer disconnected")) {
    if (!this.active) return;
    this.active = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer); pending.reject(cause);
    }
    this.pending.clear();
    this.child?.stdin.destroy();
    if (this.child && !this.child.killed) this.child.kill();
  }
}

export class Broker {
  constructor(config, { spawnFn = spawn, sendHost = () => {} } = {}) {
    this.config = config;
    this.spawnFn = spawnFn;
    this.sendHost = sendHost;
    this.pendingClient = new Map();
    this.peers = new Map();
    this.aliases = new Map();
    this.grants = new Set();
    this.terminals = new Map();
    this.todos = [];
    this.native = new Map();
    this.groups = {};
    for (const group of ["standard", "computer_use"]) {
      const file = join(ROOT, "tool_groups", group + ".json");
      const definitions = JSON.parse(readFileSync(file, "utf8"));
      requireCondition(Array.isArray(definitions), "Invalid native tool group: " + group);
      this.groups[group] = definitions;
      for (const def of definitions) {
        const tool = def?.function;
        requireCondition(nonempty(tool?.name) && object(tool?.parameters) &&
          !this.native.has(tool.name), "Duplicate or invalid native tool schema: " + group);
        this.native.set(tool.name, { ...tool, validate: validator.compile(tool.parameters) });
      }
    }
    this.computer = new ComputerUse(config, { spawnFn: this.spawnFn,
      definitions: this.groups.computer_use });
  }
  async start() {
    const results = [];
    for (const spec of this.config.downstream.values()) {
      if (!spec.connected) continue;
      const peer = new Peer(spec, this.config, (request, source) => {
        // Server-initiated child RPC gets its own outer correlation id.
        void this.relayChildRequest(request, source);
      }, this.spawnFn);
      try {
        await peer.initialize();
        for (const entry of peer.tools.values()) {
          const alias = "mcp__" + spec.id + "__" + entry.name.replace(/[^a-zA-Z0-9_]/g, "_");
          requireCondition(!this.aliases.has(alias) && !this.native.has(alias),
            "Duplicate MCP tool alias: " + alias);
          this.aliases.set(alias, { peer, name: entry.name, definition: entry });
        }
        this.peers.set(spec.id, peer);
        results.push({ id: spec.id, connected: true, tools: peer.tools.size });
      } catch (error) {
        peer.close(error);
        results.push({ id: spec.id, connected: false, error: String(error) });
      }
    }
    return results;
  }
  async relayChildRequest(request, peer) {
    const id = "child_" + randomUUID();
    const originalId = request.id;
    try {
      const result = await this.requestHost(request.method, request.params);
      peer.send(rpcResult(originalId, result));
    } catch (err) {
      if (peer.active) peer.send(rpcError(originalId, -32603, String(err)));
    }
    void id;
  }
  async requestHost(method, params) {
    const id = "permission_" + randomUUID();
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pendingClient.delete(id); reject(new Error("Host did not answer elicitation"));
      }, this.config.timeoutMs);
      timer.unref?.();
      this.pendingClient.set(id, { resolve: resolvePromise, reject, timer });
      try { this.sendHost({ jsonrpc: "2.0", id, method, params }); }
      catch (cause) { clearTimeout(timer); this.pendingClient.delete(id); reject(cause); }
    });
  }
  takeClientReply(message) {
    if (message?.id === undefined || message?.method) return false;
    const pending = this.pendingClient.get(String(message.id));
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingClient.delete(String(message.id));
    if (message.error) pending.reject(new Error(message.error.message ?? "Host denied request"));
    else pending.resolve(message.result);
    return true;
  }
  async requestAccess(data, capabilities) {
    const path = data.path;
    requireCondition(nonempty(path) && isAbsolute(path), "RequestWorkspaceAccess requires an absolute directory");
    const requested = existingDirectory(path, "Requested write permission");
    const permission = this.config.permissions;
    const inWorkspace = requested.toLowerCase() === this.config.workspace.toLowerCase();
    if (this.grants.has(requested) || inWorkspace && !permission.readOnly)
      return { status: "approved", access: "read_write", path: requested, applies_to: "following_tools" };
    if (permission.mode === "workspace_rw_deny")
      return { status: "denied", access: "none", path: requested, applies_to: "none" };
    if (permission.mode !== "workspace_rw_auto") {
      // MCP elicitation is a real server-to-client request. No client
      // capability means no permission: a model's arguments cannot approve it.
      if (!object(capabilities?.elicitation)) return {
        status: "denied", access: "none", path: requested, applies_to: "none",
        message: "Client has no MCP elicitation capability" };
      const result = await this.requestHost("elicitation/create", {
        message: "Allow Homegrowh native MCP to write into this directory?\n" + requested +
          "\nReason: " + (data.reason ?? ""),
        requestedSchema: { type: "object", properties: { allow: { type: "boolean" } },
          required: ["allow"] },
      });
      if (result?.action !== "accept" || result.content?.allow !== true)
        return { status: "denied", access: "none", path: requested, applies_to: "none" };
    }
    // Only the native Account Sandbox validates real write grants.
    const check = await this.validateGrant(requested);
    if (!check) throw new Error("Native Account Sandbox refused directory write grant");
    this.grants.add(requested);
    return { status: "approved", access: "read_write", path: requested, applies_to: "following_tools" };
  }
  nativeSpec(kind, executable, args, stdin, cwd = this.config.workspace) {
    const policy = this.config.permissions;
    return { kind, workspace: this.config.workspace, executable, args, cwd,
      stdin, read_roots: this.config.readRoots, grants: [...this.grants],
      read_only: policy.readOnly, network: policy.network,
      host_loopback: policy.hostLoopback, timeout_ms: this.config.timeoutMs };
  }
  async validateGrant(path) {
    const spec = this.nativeSpec("validate_grant", this.config.node, [], "");
    spec.grants.push(path);
    try { await runSandbox(this.config, spec, this.spawnFn); return true; }
    catch { return false; }
  }
  permissionsSnapshot() {
    const policy = this.config.permissions;
    return { active_repository: this.config.workspace, network_access: policy.network,
      host_loopback: policy.hostLoopback,
      filesystem_access: policy.readOnly ? "read_only" : "read_write",
      additional_writable_directories: [...this.grants], filesystem_overrides: [] };
  }
  async nativeTool(name, args, capabilities) {
    if (name === "SessionPermissions") return toolText(this.permissionsSnapshot());
    if (name === "RequestWorkspaceAccess")
      return toolText(await this.requestAccess(args, capabilities));
    if (name === "todowrite") {
      this.todos = args.todos.map(x => ({ ...x }));
      return toolText({ todos: this.todos });
    }
    if (name.startsWith("Terminal")) return this.terminalTool(name, args);
    if (name.startsWith("Computer"))
      return this.computer.execute(name, args);
    const isEdit = name === "edit_file";
    const entrypoint = isEdit
      ? fileURLToPath(new URL("./edit.worker.ts", import.meta.url))
      : this.config.toolHost;
    const packet = isEdit ? { edits: args.edits } : {
      version: 1, tool: name,
      toolCall: { id: "native_" + randomUUID(), type: "function",
        function: { name, arguments: args } },
      context: { repositoryPath: this.config.workspace },
      readFiles: [],
    };
    const result = await runSandbox(this.config,
      this.nativeSpec("run", this.config.node, [entrypoint], JSON.stringify(packet)), this.spawnFn);
    let response;
    try { response = JSON.parse(result.stdout); }
    catch { throw new Error("Native tool host produced invalid JSON"); }
    if (response.ok !== true)
      throw errorObject(name, response.error ?? "Native tool failed");
    if (isEdit) return toolText(response);
    const output = response.result?.content;
    if (Array.isArray(output)) return { content: mcpContent(output) };
    if (typeof output === "string") {
      let parsed;
      try { parsed = JSON.parse(output); } catch {}
      if (typeof parsed?.modelText === "string")
        return { content: [{ type: "text", text: parsed.modelText }],
          ...(parsed?.ok === false ? { isError: true } : {}) };
      return { content: [{ type: "text", text: output }] };
    }
    return toolText(response.result);
  }
  async startTerminal(command, shell, args) {
    requireCondition(existsSync(this.config.nativeRunner),
      "Native account_sandbox runner is missing");
    requireCondition(nonempty(this.config.terminalLauncher) && existsSync(this.config.terminalLauncher),
      "Native ConPTY needs a trusted external terminal launcher; set server.native_terminal_launcher");
    const id = "term-" + randomUUID();
    const record = { terminalId: id, command, pty: true,
      status: "starting", output: "", stderr: "", exitCode: null };
    this.terminals.set(id, record);
    const defaults = shell[0].toLowerCase() === "cmd.exe"
      ? ["/D", "/Q", "/K", command]
      : ["-NoProfile", "-NoLogo", "-NoExit", "-Command", command];
    const native = this.nativeSpec("terminal", shell[0], defaults, "",
      args.workdir ? resolve(this.config.workspace, args.workdir) : this.config.workspace);
    native.terminal_launcher = this.config.terminalLauncher;
    native.columns = 120;
    native.rows = 30;
    const child = this.spawnFn(this.config.nativeRunner, [],
      { cwd: this.config.workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    Object.defineProperty(record, "child", { value: child, enumerable: false, writable: true });
    const started = new Promise((done, fail) => {
      let settled = false, diag = "";
      const timer = setTimeout(() => {
        if (!settled) { child.kill(); fail(new Error("Native ConPTY startup timed out")); settled = true; }
      }, Math.min(this.config.timeoutMs, 15000));
      timer.unref?.();
      child.stdout.on("data", chunk => {
        record.output = (record.output + chunk.toString("utf8")).slice(-128 * 1024);
      });
      child.stderr.on("data", chunk => {
        diag += chunk.toString("utf8");
        if (Buffer.byteLength(diag) > 256 * 1024) {
          child.kill();
          record.status = "failed";
          return;
        }
        let pos;
        while ((pos = diag.indexOf("\n")) !== -1) {
          const line = diag.slice(0, pos).trim();
          diag = diag.slice(pos + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch {}
          if (event?.event === "terminal_started") {
            record.status = "running";
            record.pid = event.pid;
            if (!settled) { settled = true; clearTimeout(timer); done(record); }
          } else if (event?.event === "terminal_control") {
            const ack = record.killAck;
            if (ack) { record.killAck = null; ack(event); }
          } else {
            record.stderr = (record.stderr + line + "\n").slice(-32768);
          }
        }
      });
      child.once("error", error => {
        record.status = "failed";
        if (!settled) { settled = true; clearTimeout(timer); fail(error); }
      });
      child.once("close", code => {
        record.status = record.status === "failed" ? "failed" : "exited";
        record.exitCode = code;
        record.child = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          fail(new Error("Native ConPTY exited before startup: " + record.stderr));
        }
      });
      child.stdin.write(JSON.stringify(native) + "\n");
    });
    try {
      await started;
      return { terminalId: id, status: "running", pid: record.pid };
    } catch (error) {
      record.status = "failed";
      record.stderr = String(error?.message ?? error);
      throw error;
    }
  }
  async terminalTool(name, args) {
    if (name === "TerminalRun") {
      // The standalone MCP server has no trusted Desktop consent channel.
      // Exposing sandbox:false in the shared tool schema must never turn a
      // model-supplied option into permission to bypass native PSEC.
      if (args.sandbox === false)
        throw new Error("TerminalRun sandbox:false requires interactive Desktop Session approval; standalone MCP cannot grant it");
      const shell = args.shell ?? "auto";
      const candidates = shell === "cmd" ? ["cmd.exe", ["/d", "/s", "/c"]]
        : shell === "powershell" || shell === "auto" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"]]
          : shell === "pwsh" ? ["pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command"]]
            : null;
      if (!candidates) throw new Error("Requested shell is not supported on Windows native PSEC");
      if (args.pty !== false) {
        const results = [];
        for (const command of args.commands) {
          try { results.push(await this.startTerminal(command, candidates, args)); }
          catch (error) { results.push({ status: "failed", error: String(error) }); }
        }
        return toolText({ commands: results });
      }
      const outcomes = await Promise.all(args.commands.map(async (command) => {
        const id = "term-" + randomUUID();
        const record = { terminalId: id, status: "running", command, output: "", exitCode: null };
        this.terminals.set(id, record);
        try {
          const result = await runSandbox(this.config,
            this.nativeSpec("run", candidates[0], [...candidates[1], command], "",
              args.workdir ? resolve(this.config.workspace, args.workdir) : this.config.workspace),
            this.spawnFn);
          record.status = "exited";
          record.output = result.stdout;
          record.exitCode = result.exit_code;
          return { terminalId: id, status: "exited", exitCode: result.exit_code, stdout: result.stdout,
            stderr: result.stderr };
        } catch (cause) {
          record.status = "failed";
          record.output = String(cause);
          return { terminalId: id, status: "failed", error: String(cause) };
        }
      }));
      return toolText({ commands: outcomes });
    }
    if (name === "TerminalList") return toolText({ terminals: [...this.terminals.keys()] });
    if (name === "TerminalInput") {
      const terminal = this.terminals.get(args.terminalId);
      if (!terminal || !terminal.pty || terminal.status !== "running" || !terminal.child?.stdin.writable)
        throw new Error("TerminalInput requires a running native ConPTY owned by this plugin");
      terminal.child.stdin.write(JSON.stringify({ text: args.text }) + "\n");
      return toolText({ terminalId: args.terminalId, status: "queued" });
    }
    if (name === "TerminalKill") {
      const terminal = this.terminals.get(args.terminalId);
      if (!terminal || !terminal.pty || terminal.status !== "running" || !terminal.child?.stdin.writable)
        throw new Error("TerminalKill requires a running native ConPTY owned by this plugin");
      const ack = new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { terminal.killAck = null;
          reject(new Error("Native terminal kill acknowledgement timed out")); }, 10000);
        timer.unref?.();
        terminal.killAck = event => { clearTimeout(timer);
          if (event.ok) resolvePromise(event); else reject(new Error("Native terminal kill rejected: " + JSON.stringify(event.error))); };
      });
      terminal.child.stdin.write(JSON.stringify({ kill: true }) + "\n");
      await ack;
      return toolText({ terminalId: args.terminalId, status: "kill_acknowledged" });
    }
    if (name === "TerminalManager") {
      const ids = args.terminalId ? [args.terminalId] : args.terminalIds ??
        [...this.terminals.keys()];
      return toolText({ terminals: ids.map(id => {
        const value = this.terminals.get(id);
        return value ? { terminalId: id, status: value.status, exitCode: value.exitCode,
          output: value.output, stderr: value.stderr, pid: value.pid ?? null }
          : { terminalId: id, status: "unknown" };
      }) });
    }
    throw new Error("This terminal operation requires an active interactive PTY; unavailable");
  }
  catalog(args) {
    requireCondition(object(args), "ToolCatalog requires an object");
    if (args.action === "list_native" && Object.keys(args).length === 1)
      return { groups: Object.entries(this.groups).map(([group, definitions]) =>
        ({ group, available: true, definitions })) };
    if (args.action === "native" && typeof args.group === "string" && Object.keys(args).length === 2) {
      requireCondition(Object.hasOwn(this.groups, args.group), "Unknown native group");
      return { group: args.group, status: "available", definitions: this.groups[args.group] };
    }
    if (args.action === "list_mcp" && Object.keys(args).length === 1)
      return { servers: [...this.peers.values()].filter(x => x.active).map(x =>
        ({ server_id: x.spec.id, name: x.spec.name, connected: true, tools: x.tools.size })) };
    if (args.action === "mcp" && Object.keys(args).length === 2 &&
      Array.isArray(args.servers) && args.servers.length > 0 &&
      new Set(args.servers).size === args.servers.length) {
      return { servers: args.servers.map(id => {
        const peer = this.peers.get(id);
        requireCondition(peer?.active, "Downstream MCP is not connected: " + String(id));
        return { server_id: id, name: peer.spec.name,
          definitions: [...this.aliases.entries()].filter(([,route]) => route.peer === peer)
            .map(([alias, route]) => ({ name: alias, original_name: route.name,
              description: route.definition.description ?? "", inputSchema: route.definition.inputSchema })) };
      }) };
    }
    throw new TypeError("ToolCatalog expects action=list_native|native|list_mcp|mcp and exact fields");
  }
  async execute(args, capabilities) {
    requireCondition(object(args) && Array.isArray(args.calls) &&
      args.calls.length >= 1 && args.calls.length <= 64 &&
      Object.keys(args).every(key => key === "calls" || key === "statusMessage") &&
      (typeof args.statusMessage === "string" &&
        args.statusMessage.trim().length > 0 && args.statusMessage.length <= 500 &&
        !args.statusMessage.includes("\0")), "Execute requires calls[1..64] and nonempty statusMessage");
    requireCondition(new Set(args.calls.map(x => x?.id)).size === args.calls.length,
      "Duplicate Execute child IDs");
    const results = [];
    // Execute sequentially to preserve permission changes, terminal identities,
    // and MCP call order. Parallelism can be added later for independent reads.
    for (const call of args.calls) {
      if (!nonempty(call?.id) || !nonempty(call?.tool) || !object(call?.data) ||
        Object.keys(call).some(x => !["id", "tool", "data"].includes(x)))
        throw new TypeError("Invalid Execute child arguments");
      try {
        const native = this.native.get(call.tool);
        let value;
        if (native) {
          requireCondition(native.validate(call.data),
            "Invalid " + call.tool + " arguments: " + validator.errorsText(native.validate.errors));
          value = await this.nativeTool(call.tool, call.data, capabilities);
        } else {
          const route = this.aliases.get(call.tool);
          requireCondition(route?.peer.active, "Unknown or disconnected MCP tool: " + call.tool);
          const check = validator.compile(route.definition.inputSchema);
          requireCondition(check(call.data), "Invalid MCP tool arguments: " + validator.errorsText(check.errors));
          const result = await route.peer.request("tools/call", { name: route.name, arguments: call.data });
          requireCondition(Array.isArray(result?.content), "Invalid downstream MCP tool result");
          value = result;
        }
        results.push({ id: call.id, tool: call.tool, ok: !value?.isError,
          value, error: null });
      } catch (cause) {
        results.push({ id: call.id, tool: call.tool, ok: false,
          value: null, error: errorObject(call.tool, cause) });
      }
    }
    // Own the model-facing copy here, independent of Session V2's renderer.
    // The complete structured records remain available to MCP clients under
    // structuredContent, while the model-facing text has exactly one ordered
    // [child-id] tool-name section per call, including partial failures.
    const modelText = modelTextForExecute(results);
    const structuredContent = { results: withoutImageBytes(results), modelText };
    const content = [{ type: "text", text: modelText }];
    // MCP image data is emitted as actual image blocks, not textual data URLs.
    for (const result of results) {
      if (result.value?.content)
        for (const part of result.value.content)
          if (part.type === "image") content.push(part);
    }
    return { content, structuredContent, isError: results.some(x => !x.ok) };
  }
  async handle(message, clientCapabilities = {}) {
    if (!object(message) || message.jsonrpc !== "2.0") return rpcError(message?.id ?? null, -32600, "Invalid MCP JSON-RPC");
    if (message.method === undefined) {
      this.takeClientReply(message); return null;
    }
    if (message.id === undefined) return null;
    const id = message.id;
    try {
      switch (message.method) {
        case "initialize":
          return rpcResult(id, { protocolVersion: DEFAULT_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: this.config.name, version: "0.1.0" },
            instructions: "Only ToolCatalog and Execute are published. Native child tools and downstream MCP tools are reached through Execute. Use ToolCatalog for definitions. Permissions are configured in TOML and enforced by the native Account Sandbox." });
        case "ping": return rpcResult(id, {});
        case "tools/list": return rpcResult(id, { tools: HOST_TOOLS });
        case "tools/call": {
          const name = message.params?.name;
          const args = message.params?.arguments;
          if (name === "ToolCatalog") {
            const value = this.catalog(args);
            return rpcResult(id, { content: [{ type: "text", text: modelTextForTool(name, value) }],
              structuredContent: value });
          }
          if (name === "Execute") return rpcResult(id, await this.execute(args, clientCapabilities));
          return rpcResult(id, toolError("Unknown tool (only ToolCatalog and Execute are public)"));
        }
        default: return rpcError(id, -32601, "Unknown MCP method");
      }
    } catch (cause) {
      if (message.method === "tools/call")
        return rpcResult(id, toolError(String(cause?.message ?? cause)));
      return rpcError(id, -32603, String(cause));
    }
  }
  close() {
    const computerClosed = this.computer.close();
    for (const peer of this.peers.values()) peer.close();
    for (const terminal of this.terminals.values()) {
      if (terminal.pty && terminal.status === "running" && terminal.child?.stdin.writable)
        terminal.child.stdin.write(JSON.stringify({ kill: true }) + "\n");
    }
    for (const pending of this.pendingClient.values()) {
      clearTimeout(pending.timer); pending.reject(new Error("MCP host closed"));
    }
    this.pendingClient.clear();
    return computerClosed;
  }
}

export async function startStdio(config) {
  const send = packet => process.stdout.write(JSON.stringify(packet) + "\n");
  const broker = new Broker(config, { sendHost: send });
  const peers = await broker.start();
  for (const peer of peers.filter(x => !x.connected))
    console.error("Downstream MCP not ready:", peer.id, peer.error);
  let capabilities = {};
  let input = "";
  process.stdin.setEncoding("utf8");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Multiple calls can run concurrently; each retains its JSON-RPC id.
  lines.on("line", line => {
    if (Buffer.byteLength(line) > MAX_WIRE_BYTES) {
      send(rpcError(null, -32700, "MCP input line too large")); return;
    }
    let message;
    try { message = JSON.parse(line); }
    catch { send(rpcError(null, -32700, "Invalid MCP JSON")); return; }
    if (message?.method === "initialize")
      capabilities = message.params?.capabilities ?? {};
    void broker.handle(message, capabilities).then(response => {
      if (response) send(response);
    }, error => send(rpcError(message?.id ?? null, -32603, String(error))));
  });
  lines.once("close", () => { void broker.close(); });
  return broker;
}

export async function startHttp(config, { token = process.env.HH_NATIVE_MCP_HTTP_TOKEN } = {}) {
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(token ?? ""))
    throw new Error("HTTP MCP requires a random 40..128 character HH_NATIVE_MCP_HTTP_TOKEN");
  const pathname = "/mcp/" + token;
  const subscribers = new Set();
  const sessionId = randomUUID();
  let clientCapabilities = {};
  const sendHost = message => {
    if (subscribers.size === 0)
      throw new Error("No active MCP SSE client for elicitation");
    const payload = "event: message\ndata: " + JSON.stringify(message) + "\n\n";
    for (const res of subscribers) if (!res.destroyed && !res.writableEnded) res.write(payload);
  };
  const broker = new Broker(config, { sendHost });
  const connected = await broker.start();
  for (const peer of connected.filter(x => !x.connected))
    console.error("Downstream MCP not ready:", peer.id, peer.error);
  const send = (res, status, packet, extra = {}) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
    res.end(packet === undefined ? "" : JSON.stringify(packet));
  };
  const server = createServer((req, res) => { void (async () => {
    try {
      const route = new URL(req.url, "http://127.0.0.1");
      if (route.pathname !== pathname || route.search) return send(res, 404, { error: "not_found" });
      // A browser Origin, when supplied, must match this loopback endpoint.
      // Server-to-server MCP callers commonly send no Origin header.
      const origin = req.headers.origin;
      if (origin && !["http://127.0.0.1:" + server.address().port,
        "http://localhost:" + server.address().port].includes(origin))
        return send(res, 403, { error: "forbidden_origin" });
      if (req.method === "GET") {
        if (req.headers["mcp-session-id"] !== sessionId)
          return send(res, 400, { error: "invalid_session" });
        if (!req.headers.accept?.includes("text/event-stream"))
          return send(res, 406, { error: "not_acceptable" });
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform", "connection": "keep-alive",
          "x-accel-buffering": "no" });
        res.write(": native-mcp\n\n");
        subscribers.add(res);
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(": native-mcp\n\n");
        }, 10000);
        heartbeat.unref?.();
        res.once("close", () => { clearInterval(heartbeat); subscribers.delete(res); });
        return;
      }
      if (req.method === "DELETE")
        return send(res, 405, { error: "session_delete_not_supported" });
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return send(res, 413, { error: "request_too_large" });
        chunks.push(chunk);
      }
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return send(res, 400, rpcError(null, -32700, "Invalid JSON")); }
      if (!message || message.jsonrpc !== "2.0")
        return send(res, 400, rpcError(message?.id ?? null, -32600, "Invalid JSON-RPC"));
      if (message.method === "initialize") {
        if (req.headers["mcp-session-id"] !== undefined)
          return send(res, 400, { error: "unexpected_initial_session" });
        clientCapabilities = message.params?.capabilities ?? {};
      } else if (req.headers["mcp-session-id"] !== sessionId) {
        return send(res, 400, { error: "invalid_session" });
      }
      const headers = { "mcp-session-id": sessionId };
      const wantsStream = message.method === "tools/call" &&
        typeof req.headers.accept === "string" && req.headers.accept.includes("text/event-stream");
      if (wantsStream) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform", "connection": "keep-alive",
          "mcp-session-id": sessionId });
        res.write(": native-mcp-tool-pending\n\n");
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded)
            res.write(": native-mcp-tool-pending\n\n");
        }, 10000);
        heartbeat.unref?.();
        try {
          const answer = await broker.handle(message, clientCapabilities);
          if (answer && !res.destroyed && !res.writableEnded)
            res.write("event: message\ndata: " + JSON.stringify(answer) + "\n\n");
        } finally { clearInterval(heartbeat); if (!res.writableEnded) res.end(); }
      } else {
        const response = await broker.handle(message, clientCapabilities);
        if (response === null) return send(res, 202, undefined, headers);
        return send(res, 200, response, headers);
      }
    } catch (cause) {
      return send(res, 500, rpcError(null, -32603, String(cause?.message ?? cause)));
    }
  })(); });
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(config.httpPort, "127.0.0.1", done);
  });
  return {
    broker, endpoint: "http://127.0.0.1:" + server.address().port + pathname,
    async close() {
      for (const res of subscribers) res.end();
      subscribers.clear();
      await broker.close();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--config");
  const configFile = index >= 0 ? process.argv[index + 1] : join(ROOT, "config.toml");
  try {
    const config = loadConfig(configFile);
    if (config.transport === "http") {
      const service = await startHttp(config);
      console.error("Native MCP HTTP endpoint:", service.endpoint);
    } else await startStdio(config);
  }
  catch (error) { console.error("native MCP startup:", error); process.exitCode = 1; }
}

