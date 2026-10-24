import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, watchFile, unwatchFile } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { DEFAULT_PORT } from "./config.mjs";
import { readProxyKey } from "./credential.mjs";
import { postMcpRelay } from "./relay-http.mjs";
import { asMcpToolResult } from "./tool-result-text.mjs";
import { createNormalToolExecutor } from "./normal-tool.mjs";

const PROTOCOL_VERSION = "2025-11-25";
const MAX_JSONRPC_LINE = 1024 * 1024;
const DIRECT_PREFIX = "hh_";
// Do not forward a cached pre-migration write API. Other unknown names may be
// tools supplied by a Session-owned MCP server and remain valid dispatch targets.
const RETIRED_NATIVE_TOOLS = new Set(["TerminalWrite"]);
export const LIVE_CATALOG_TOOL_NAME = "__catalog__";
export const AWAIT_PENDING_TOOL_NAME = "__await__";
const MCP_WAIT_SLICE_MS = 60_000;
const FINISHED_RESULT_RETENTION_MS = 15 * 60_000;
const MAX_TRACKED_CALLS = 128;
const CANONICAL_TOOL_PATHS = [
  "../../../package/tools/src/tool_definitions.json",
  "../../../package/tools/src/tool_groups/standard.json",
  "../../../package/tools/src/tool_groups/computer_use.json",
].map(p => fileURLToPath(new URL(p, import.meta.url)));
// Native COS turns use a separate local Responses gateway. The token prefix is
// minted by ToolRelay, not supplied by the model. Keep browser-engine turns on
// their existing port; never guess/fallback across Session V2 tool authorities.
export const COS_NATIVE_PORT = 20132;
export function relayPortForToken(token, defaultPort = DEFAULT_PORT) {
  return typeof token === "string" && token.startsWith("hhcos_") ? COS_NATIVE_PORT : defaultPort;
}

function fail(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }
function success(id, result) { return { jsonrpc: "2.0", id, result }; }
function toolFailure(id, message) {
  return success(id, { content: [{ type: "text", text: message }], isError: true });
}

/** Advertise every built-in Harness tool schema before a model turn begins.
 * ChatGPT's MCP tool definitions are static for the conversation: LoadTool
 * cannot dynamically add hh_read or Computer* to the ChatGPT tool picker.
 * This catalog only describes tools; the active Session V2 request remains
 * the sole authority for whether a particular tool call is permitted. */
export function readCanonicalTools() {
  const entries = CANONICAL_TOOL_PATHS.flatMap(p => {
    const content = JSON.parse(readFileSync(p, "utf8"));
    if (!Array.isArray(content)) throw new TypeError("Invalid Session V2 canonical tool list");
    return content;
  });
  const result = entries.filter(entry => entry?.type === "function" &&
    typeof entry.function?.name === "string" && entry.function.parameters?.type === "object")
    .map(entry => entry.function);
  if (result.length !== entries.length || new Set(result.map(x => x.name)).size !== result.length) {
    throw new TypeError("Invalid or duplicate canonical Session V2 tools");
  }
  return result;
}

/** File replacements (including atomic editor saves) must invalidate a
 * long-lived MCP client's cached tool catalog without restarting the tunnel.
 * Parsing/validation stays in createMcpHandler; no invalid partial edit is
 * ever published. Polling file stats works for Windows rename-on-save too. */
export function watchCanonicalToolCatalog(onChange, { paths = CANONICAL_TOOL_PATHS,
  intervalMs = 1000 } = {}) {
  if (typeof onChange !== "function") throw new TypeError("onChange is required");
  const notify = () => { try { onChange(); } catch { /* retry on the next file change */ } };
  for (const path of paths) watchFile(path, { persistent: false, interval: intervalMs }, notify);
  return () => { for (const path of paths) unwatchFile(path, notify); };
}

export function nativeMcpTools(definitions = readCanonicalTools()) {
  const tools = definitions.map(def => ({
    name: DIRECT_PREFIX + def.name,
    title: `Homegrowh Harness: ${def.name}`,
    description: `Native Harness tool ${def.name}. ${def.description ?? ""} ` +
      "Use the live Harness turn_token inside an active Harness request, or turn_token='normal' " +
      "for the separate plugin-owned direct executor (restricted tool subset and workspace permissions).",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["turn_token", "arguments"],
      properties: {
        turn_token: { type: "string", description: "Exact live Harness turn_token, or 'normal' for independent direct MCP execution" },
        arguments: def.parameters,
      },
    },
  }));
  return tools;
}

function currentToolCatalog(definitions, input) {
  if (Object.keys(input).some(key => !["names"].includes(key)) ||
      (input.names !== undefined &&
        (!Array.isArray(input.names) || input.names.length > 100 ||
          input.names.some(name => typeof name !== "string" || !name || name.length > 128))))
    return { content: [{ type: "text", text:
      "Catalog arguments must be {} or {names:[case-sensitive tool names]}." }], isError: true };
  const names = input.names;
  const selected = names === undefined ? definitions : definitions.filter(def => names.includes(def.name));
  const unknown = names === undefined ? [] : names.filter(name => !definitions.some(def => def.name === name));
  const result = {
    catalogVersion: createHash("sha256").update(JSON.stringify(definitions)).digest("hex").slice(0, 16),
    // The list is intentionally short until a model asks about particular tools.
    tools: selected.map(def => names === undefined
      ? { name: def.name, required: def.parameters.required ?? [] }
      : { name: def.name, description: def.description ?? "", parameters: def.parameters }),
    ...(unknown.length ? { unknown } : {}),
    note: "Catalog is descriptive only. Live tokens require registered Session V2 tools; the literal token 'normal' uses the plugin tool-only executor (read/glob/grep, plus write only if explicitly enabled).",
  };
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

/** MCP stdio sidecar. It executes NOTHING: Session V2 remains tool owner.
 * Read canonical JSON afresh on every tools/list and tools/call. The host may
 * change tool groups while an MCP process remains alive; its validator must
 * never retain an old edit_file/read/write schema after such a change.
 * Consumers that supply a fixed array retain a fixed test/runtime catalog. */
export function createMcpHandler({ invokeTool, invokeNormalTool, definitions = readCanonicalTools,
  onToolStart, onCatalogChange, waitSliceMs = MCP_WAIT_SLICE_MS } = {}) {
  if (typeof invokeTool !== "function") throw new TypeError("invokeTool is required");
  if (!Number.isInteger(waitSliceMs) || waitSliceMs < 1 || waitSliceMs > 90_000)
    throw new TypeError("Invalid MCP tool-result wait slice");
  const getDefinitions = typeof definitions === "function" ? definitions : () => definitions;
  let fingerprint = null;
  let catalog = [], native = new Map(), validates = new Map();
  const pendingById = new Map();
  const pendingByArgs = new Map();
  const validator = new Ajv2020({ strict: false, allErrors: true });
  function pruneFinished() {
    const now = Date.now();
    for (const [id, call] of pendingById) {
      if (!call.settled || now - call.finishedAt < FINISHED_RESULT_RETENTION_MS) continue;
      pendingById.delete(id);
      if (pendingByArgs.get(call.key) === call) pendingByArgs.delete(call.key);
    }
  }
  function pendingResult(call) {
    return { content: [{ type: "text", text: JSON.stringify({
      status: "running", pending_id: call.id, tool_name: call.toolName,
      message: "The original Session V2 tool call is still running; it has NOT completed or failed. " +
        "Do not run the original tool again. Call the existing harness_call MCP tool with " +
        `the SAME turn_token, tool_name='${AWAIT_PENDING_TOOL_NAME}', ` +
        `arguments={\"pending_id\":\"${call.id}\"} to await its result. ` +
        "Repeat that wait only if it still reports running. Do not finalize the answer until the real result is returned.",
    }) }] };
  }
  async function awaitResult(call) {
    if (call.settled) return call.result;
    let timer;
    try {
      const outcome = await Promise.race([
        call.completion.then(() => "done"),
        new Promise(resolve => { timer = setTimeout(() => resolve("pending"), waitSliceMs); }),
      ]);
      if (outcome === "done" || call.settled) return call.result;
      call.deferred = true;
      return pendingResult(call);
    } finally { clearTimeout(timer); }
  }
  function trackCall(turnToken, toolName, args) {
    pruneFinished();
    const key = JSON.stringify([turnToken, toolName, args]);
    const existing = pendingByArgs.get(key);
    if (existing) return existing;
    if (pendingById.size >= MAX_TRACKED_CALLS)
      throw new Error("Too many pending Session V2 tool calls");
    const call = { id: randomUUID(), key, turnToken, toolName,
      settled: false, deferred: false, finishedAt: null, result: null, completion: null };
    pendingById.set(call.id, call);
    pendingByArgs.set(key, call);
    call.completion = Promise.resolve().then(() => (turnToken === "normal" ? invokeNormalTool : invokeTool)({
      turn_token: turnToken, tool_name: toolName, arguments: args,
    })).then(value => { call.result = asMcpToolResult(value); }, error => {
      call.result = { content: [{ type: "text", text:
        error instanceof Error ? error.message : String(error) }], isError: true };
    }).then(() => {
      call.settled = true;
      call.finishedAt = Date.now();
      if (!call.deferred) {
        pendingById.delete(call.id);
        if (pendingByArgs.get(key) === call) pendingByArgs.delete(key);
      }
    });
    return call;
  }
  function refresh() {
    const updated = getDefinitions();
    if (!Array.isArray(updated) || updated.some(def =>
      typeof def?.name !== "string" || def.parameters?.type !== "object") ||
      new Set(updated.map(def => def.name)).size !== updated.length)
      throw new TypeError("Invalid canonical Session V2 tool definitions");
    const nextFingerprint = JSON.stringify(updated);
    if (nextFingerprint === fingerprint) return false;
    // Compile all validators before publishing any portion of the new
    // catalog, so a malformed tool edit never exposes a partially new list.
    const nextValidates = new Map(updated.map(def =>
      [DIRECT_PREFIX + def.name, validator.compile(def.parameters)]));
    const nextNative = new Map(updated.map(def => [DIRECT_PREFIX + def.name, def]));
    const nextCatalog = nativeMcpTools(updated);
    const hadCatalog = fingerprint !== null;
    native = nextNative;
    validates = nextValidates;
    catalog = nextCatalog;
    fingerprint = nextFingerprint;
    if (hadCatalog) onCatalogChange?.();
    return true;
  }
  const handle = async request => {
    if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") return fail(request?.id ?? null, -32600, "Invalid MCP request");
    const { method, id, params } = request;
    if (id === undefined) return null; // MCP notification
    switch (method) {
      case "initialize":
        try { refresh(); } catch (error) { return fail(id, -32603, error.message); }
        return success(id, { protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "homegrowh-harness-tool-relay",
            version: "1.0.0+" + createHash("sha256").update(fingerprint).digest("hex").slice(0, 12) },
          instructions: "For Harness-origin calls, use the active turn_token; for a direct ChatGPT conversation, pass turn_token='normal' using the identical MCP tool schema. Normal mode runs in a separate permission-restricted plugin tool executor; Session-owned tools may be unavailable." });
      case "ping": return success(id, {});
      case "tools/list":
        try { refresh(); } catch (error) { return fail(id, -32603, error.message); }
        return success(id, { tools: [...catalog, {
        name: "harness_call", title: "Homegrowh Harness tool",
        description: "Invoke one Harness tool with the live turn_token, or turn_token='normal' for direct plugin-owned execution. If ChatGPT cached an old hh_* schema, use tool_name='__catalog__' with arguments={} or {names:['read']}. Long calls may return status=running with pending_id; use tool_name='__await__' with the SAME token and pending_id, never execute the original tool again. Direct normal mode has a limited tool allowlist and independent workspace permissions.",
        inputSchema: { type: "object", additionalProperties: false,
          required: ["turn_token", "tool_name", "arguments"],
          properties: {
            turn_token: { type: "string", description: "Live Harness turn_token, or 'normal' for direct execution" },
            tool_name: { type: "string", description: "Exact Session V2 tool name; reserved __catalog__ returns the current on-disk tool definitions without executing any tool" },
            arguments: { type: "object", additionalProperties: true, description: "Arguments that match the selected Harness tool schema" },
          } },
      }] });
      case "tools/call": {
        try { refresh(); } catch (error) { return toolFailure(id, error.message); }
        const input = params?.arguments;
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            typeof input.turn_token !== "string" ||
            (input.turn_token !== "normal" && !/^(hhturn_|hhcos_)[A-Za-z0-9_-]{32,}$/.test(input.turn_token)) ||
            !input.arguments || typeof input.arguments !== "object" || Array.isArray(input.arguments)) {
          return toolFailure(id, "A live Harness turn_token and object arguments are required");
        }
        let toolName;
        if (params.name === "harness_call") {
          if (typeof input.tool_name !== "string") return toolFailure(id, "Invalid harness_call tool_name");
          toolName = input.tool_name;
          if (toolName === LIVE_CATALOG_TOOL_NAME)
            return success(id, currentToolCatalog([...native.values()], input.arguments));
          if (toolName === AWAIT_PENDING_TOOL_NAME) {
            pruneFinished();
            const pendingId = input.arguments.pending_id;
            if (typeof pendingId !== "string" || Object.keys(input.arguments).length !== 1)
              return toolFailure(id, "__await__ requires only a pending_id string");
            const call = pendingById.get(pendingId);
            if (!call || call.turnToken !== input.turn_token)
              return toolFailure(id, "Unknown pending tool call for this active Session V2 turn");
            const progressToken = params?._meta?.progressToken;
            const finishProgress = (typeof onToolStart === "function" &&
              (typeof progressToken === "string" || typeof progressToken === "number"))
              ? onToolStart(progressToken) : null;
            try { return success(id, await awaitResult(call)); }
            finally { finishProgress?.(); }
          }
          if (RETIRED_NATIVE_TOOLS.has(toolName) && !native.has(DIRECT_PREFIX + toolName))
            return toolFailure(id, `${toolName} was removed. Use TerminalRun with commands:[...] to run commands, or TerminalInput with terminalId, commandId and text to write stdin.`);
          // The legacy dispatcher remains available for request-registered MCP
          // tools outside the built-in catalog. Known built-ins must obey their
          // live canonical schemas just like direct hh_* calls.
          const canonicalValidator = validates.get(DIRECT_PREFIX + toolName);
          if (canonicalValidator && !canonicalValidator(input.arguments))
            return toolFailure(id, `Invalid native MCP arguments for ${toolName}; query __catalog__ for its current schema`);
        } else {
          const def = native.get(params.name);
          if (!def) return toolFailure(id, "Unknown native Harness MCP tool");
          if (Object.keys(input).some(x => !["turn_token", "arguments"].includes(x))) {
            return toolFailure(id, "Unexpected arguments for a native Harness MCP tool");
          }
          if (!validates.get(params.name)(input.arguments)) {
            return toolFailure(id, `Invalid native MCP arguments for ${def.name}`);
          }
          toolName = def.name;
        }
        if (input.turn_token === "normal" && typeof invokeNormalTool !== "function")
          return toolFailure(id, "Direct MCP normal mode is not configured");
        const progressToken = params?._meta?.progressToken;
        const finishProgress = (typeof onToolStart === "function" &&
          (typeof progressToken === "string" || typeof progressToken === "number"))
          ? onToolStart(progressToken) : null;
        try {
          const call = trackCall(input.turn_token, toolName, input.arguments);
          const result = await awaitResult(call);
          return success(id, result);
        } catch (error) {
          return success(id, { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });
        } finally {
          finishProgress?.();
        }
      }
      default: return fail(id, -32601, "Unknown MCP method");
    }
  };
  handle.refreshCatalog = refresh;
  return handle;
}

export async function startMcpStdio({ port = DEFAULT_PORT, key = readProxyKey() } = {}) {
  if (!key) throw new Error("ChatGPT Web local credential not installed");
  const send = packet => { process.stdout.write(JSON.stringify(packet) + "\n"); };
  let initialized = false;
  const handler = createMcpHandler({ invokeNormalTool: createNormalToolExecutor(), invokeTool: async params => {
    const relayPort = relayPortForToken(params.turn_token, port);
    return postMcpRelay({ port: relayPort, key, params });
  }, onCatalogChange() {
    if (initialized) send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }, onToolStart(progressToken) {
    // A tunnel may otherwise see no bytes for the entire duration of a long
    // Shell/tool call. MCP progress notifications are legal ONLY when the
    // client supplied a progressToken; they never stand in for the real result.
    let progress = 0;
    const notify = () => send({ jsonrpc: "2.0", method: "notifications/progress",
      params: { progressToken, progress: ++progress,
        message: "Session V2 tool is still running" } });
    notify();
    const timer = setInterval(notify, 10_000);
    timer.unref?.();
    return () => clearInterval(timer);
  } });
  handler.refreshCatalog();
  const stopWatching = watchCanonicalToolCatalog(() => handler.refreshCatalog());
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.once("close", stopWatching);
  lines.on("line", line => {
    if (line.length > MAX_JSONRPC_LINE) { send(fail(null, -32700, "MCP request exceeds size limit")); return; }
    let parsed;
    try { parsed = JSON.parse(line); }
    catch { send(fail(null, -32700, "MCP request is not JSON")); return; }
    void Promise.resolve(handler(parsed)).then(reply => {
      if (parsed?.method === "initialize" && reply?.result) initialized = true;
      if (reply) send(reply); return undefined; })
      .catch(error => { send(fail(parsed?.id ?? null, -32603, error.message)); });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startMcpStdio().catch(error => { console.error("ChatGPT Web MCP server:", error.message); process.exitCode = 1; });
}
