import { normalize_error, is_hh_error } from "@hh/error-contract";
import { createGateway as createGatewayRuntime, probeCodexGatewayLive as probeGateway,
  createCodexCacheState as createCacheState, createCredentialManager as credentialManager } from "./gateway.mts";
import { extensionModels, applyPromptCacheTtl, cachePrefixFingerprint, identifyLitePrefix,
  isResponsesLiteModel, serializeCodexWire, toCodexRequest, createCodexWebSocketTransport,
  WebSocketHandshakeError, requestTurn, createCodexTurnRouting } from "./websocket.mts";
import { CODEX, DEFAULT_DATA_DIR, DEFAULT_PORT, USAGE_URL,
  failure as quotaFailure, fail, normalizeCodexUsage, validateResetRequest,
  fetchCodexUsage as fetchQuota, readOwnedCodexUsage as readOwnedQuota,
  ownedCodexReset as ownedResetQuota, jsonRequest as requestQuota } from "./quota.shared_leaf.mts";
import { randomBytes } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { Worker, MessageChannel, isMainThread, parentPort, workerData } from "node:worker_threads";
import { existsSync } from "node:fs";
import { readFile, rename, mkdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, join, basename } from "node:path";
import { readCredentialCommand } from "./native-credential.mts";

// One authored backend Public entry is also the concrete isolated Worker
// target for quota and credential tasks. Both use one shared Result lifecycle.
// The one Public module is itself the worker's executable. The actual
// executing URL is authoritative in both distributed entry locations
// (backend/plugin.public.mjs and setup-local-key.mjs). This preserves the
// worker protocol without constructing a dependency on a sibling Public.
const spawnCodexWorker = workerData => new Worker(new URL(import.meta.url), { workerData });

// These are the two concrete worker entrypoints owned by the plugin. The
// generic Result lifecycle accepts a factory so the Worker target stays
// statically declared at its call site.
// Compose independently owned HTTP gateway and upstream Responses/WS protocol
// at the Plugin Public boundary. Direct gateway tests use this same factory.
const protocol = Object.freeze({ applyPromptCacheTtl, cachePrefixFingerprint, identifyLitePrefix,
  isResponsesLiteModel, serializeCodexWire, toCodexRequest, createCodexWebSocketTransport,
  WebSocketHandshakeError, requestTurn, createCodexTurnRouting });
export function createGateway(options = {}) {
  return createGatewayRuntime({ ...options, protocol, normalizeError: normalize_error, isHHError: is_hh_error });
}
export function createAccountService(options = {}) {
  return createGateway({ ...options, accountOnly: true });
}
function vendorModelEndpoint() {
  const configured = process.env.HH_VENDOR_URL;
  if (!configured) return "http://127.0.0.1:" + DEFAULT_PORT + "/v1/responses";
  let url;
  try { url = new URL(configured); }
  catch { throw invalid("extension_models", "HH_VENDOR_URL must be an absolute vendor URL"); }
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))))
    throw invalid("extension_models", "Vendor URL requires HTTPS or loopback HTTP");
  return new URL("/v1/responses", url).href;
}
export function probeCodexGatewayLive(options = {}) {
  return probeGateway({ ...options, normalizeError: normalize_error, isHHError: is_hh_error });
}
export function createCodexCacheState(options) {
  return createCacheState({ ...options, normalizeError: normalize_error });
}
export function createCredentialManager(options) {
  return credentialManager({ ...options, normalizeError: normalize_error });
}

/** The Host plugin composes its explicit setup action with the same bounded
 * worker owner used by status reads. The worker remains in its separate PID. */
export function runCodexSetupAction(action) {
  if (!["ensure-key", "local-key", "test"].includes(action))
    return Promise.reject({ source: "codex_gateway", operation: "setup_action", type: "validation_error",
      message: "Unsupported Codex setup action", data: [{ action }], causes: [] });
  return runWorker(spawnCodexWorker, {
    operation: "setup_action", workerData: { task: "setup_action", action },
  });
}

const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
const types = { "panel.html": "text/html; charset=utf-8",
  "embedded.js": "text/javascript; charset=utf-8", "embedded.css": "text/css; charset=utf-8" };
const panels = new Map();
const ID = /^[a-f0-9]{64}$/;
const failure = (operation, cause) => normalize_error(cause, { source: "codex_gateway", operation });
const invalid = (operation, message) => ({ source: "codex_gateway", operation,
  type: "validation_error", message, data: [], causes: [] });
function readBody(req, max = 256) {
  return new Promise((done, reject) => {
    let data = "", bytes = 0, tooLarge = false;
    req.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > max) { tooLarge = true; reject(Error("Panel input exceeds size limit")); req.destroy(); }
      else data += chunk.toString("utf8");
    });
    req.on("end", () => { if (!tooLarge) done(data); });
    req.on("error", reject);
  });
}
export async function openCodexSetupPanel(instanceId, rendererOrigin, {
  getAccounts = async () => ({ accounts: [], selectedAccountId: null, ownedByPanel: false }),
  selectAccount = async () => { throw Error("Codex account selection unavailable"); },
  removeAccount = async () => { throw Error("Codex account removal unavailable"); },
  disconnectAccount = async () => { throw Error("Codex account disconnect unavailable"); },
  readUsage = null, resetUsage = null,
  renameAccount = async () => { throw Error("Codex account rename unavailable"); },
  setupAction = async () => { throw Error("Codex setup action unavailable"); },
  onError = () => {},
} = {}) {
  if (typeof instanceId !== "string" || !instanceId) throw invalid("open", "Invalid panel instance ID");
  if (panels.has(instanceId)) throw invalid("open", "Codex panel instance already exists");
  if (rendererOrigin !== "self" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin)) throw invalid("open", "Invalid renderer origin");
  const standalone = rendererOrigin === "self";
  const vendor = standalone ? (await import(pathToFileURL(resolve(dist,"vendor-projection.mjs")).href)).createVendorChatPage("codex-gateway",instanceId) : null;
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  const tasks = new Map(), abort = new AbortController();
  const report = (operation, cause) => {
    const error = failure(operation, cause);
    onError(error);
    return error;
  };
  let closed = false;
  const quota = id => {
    if (tasks.has(id)) return tasks.get(id);
    const task = (readUsage ? Promise.resolve().then(() => readUsage(id, abort.signal)) : runWorker(spawnCodexWorker, {
      operation: "read_usage", workerData: { kind: "quota", task: "read_usage", accountId: id }, signal: abort.signal,
    })).then(value => ({ value, error: null }),
      cause => ({ value: null, error: report("read_usage", cause) }))
      .finally(() => tasks.delete(id));
    tasks.set(id, task);
    return task;
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    const send = (status, value) => {
      if (res.destroyed) return;
      res.writeHead(status, { "Access-Control-Allow-Origin": rendererOrigin,
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    if (vendor?.handle(req,res,route,rendererOrigin)) return;
    if (["accounts", "usage", "resets", "consume_reset", "select", "clear-selection", "disconnect", "remove", "rename", "action"].includes(route)) {
      if (closed || (req.headers.origin !== rendererOrigin && !(standalone && req.method === "GET" && req.headers.origin === undefined && req.headers["sec-fetch-site"] === "same-origin")) ||
        req.headers.host !== "127.0.0.1:" + server.address()?.port) {
        res.writeHead(403); res.end(); return;
      }
      const run = (task, operation) => void Promise.resolve().then(task)
        .then(value => send(200, { value, error: null }),
          cause => send(409, { value: null, error: report(operation, cause) }));
      if (route === "accounts" && req.method === "GET" && !url.search) {
        run(async () => {
          const current = await getAccounts();
          return { accounts: (current.accounts || []).map(({ connected, ...item }) =>
              ({ ...item, hasCredentials: item.hasCredentials ?? connected === true })),
            selectedAccountId: current.selectedAccountId ?? current.activeAccountId ?? null,
            authorizationSynced: current.authorizationSynced,
            running: current.running === true, verified: current.verified === true,
            ownedByPanel: current.ownedByPanel === true, reason: current.reason || null,
            errors: current.errors || [] };
        }, "list_accounts");
      } else if (route === "usage" && req.method === "GET" &&
        [...url.searchParams.keys()].every(key => key === "accountId") &&
        url.searchParams.getAll("accountId").length <= 1) {
        const id = url.searchParams.get("accountId");
        if (id !== null && !ID.test(id)) send(400, { value: null, error: report("read_usage", invalid("read_usage", "Invalid account ID")) });
        else void quota(id).then(reply => send(200, reply));
      } else if ((route === "resets" && req.method === "GET") ||
          (route === "consume_reset" && req.method === "POST" && req.headers["content-type"]?.startsWith("text/plain"))) {
        run(async () => {
          if ([...url.searchParams.keys()].some(key => key !== "accountId") || url.searchParams.getAll("accountId").length !== 1)
            throw invalid("banked_reset", "Invalid reset query");
          const accountId = url.searchParams.get("accountId"), consume = route === "consume_reset";
          const body = consume ? JSON.parse(await readBody(req, 4096)) : {};
          validateResetRequest(accountId, consume, body.requestId, body.creditId);
          const key = "reset:" + accountId;
          if (tasks.has(key)) throw invalid("banked_reset", "Reset request already in progress");
          const input = { accountId, consume, requestId: body.requestId, creditId: body.creditId };
          const task = resetUsage ? Promise.resolve().then(() => resetUsage(input, abort.signal)) : runWorker(spawnCodexWorker, {
            operation: "banked_reset", workerData: { kind: "quota", task: "banked_reset", accountId, consume, requestId: body.requestId, creditId: body.creditId }, signal: abort.signal,
          });
          tasks.set(key, task);
          try { return await task; } finally { tasks.delete(key); }
        }, "banked_reset");
      } else if (route === "select" && req.method === "POST" && !url.search &&
        req.headers["content-type"]?.startsWith("text/plain")) {
        run(async () => {
          const id = await readBody(req);
          if (!ID.test(id)) throw TypeError("Invalid account ID");
          const result = await selectAccount(id);
          return { selectedAccountId: result.selectedAccountId ?? result.activeAccountId ?? null };
        }, "select_account");
      } else if (["clear-selection", "disconnect"].includes(route) && req.method === "POST" && !url.search &&
        req.headers["content-type"]?.startsWith("text/plain")) {
        run(async () => {
          if (await readBody(req)) throw TypeError("Clear selection does not accept an account ID");
          const result = await disconnectAccount();
          return { selectedAccountId: result.selectedAccountId ?? result.activeAccountId ?? null };
        }, "clear_selection");
      } else if (route === "remove" && req.method === "POST" && !url.search &&
        req.headers["content-type"]?.startsWith("text/plain")) {
        run(async () => {
          const id = await readBody(req);
          if (!ID.test(id)) throw TypeError("Invalid account ID");
          const result = await removeAccount(id);
          return { selectedAccountId: result.selectedAccountId ?? result.activeAccountId ?? null, removed: id };
        }, "remove_account");
      } else if (route === "rename" && req.method === "POST" && !url.search &&
        req.headers["content-type"]?.startsWith("text/plain")) {
        run(async () => {
          const body = JSON.parse(await readBody(req));
          if (typeof body?.id !== "string" || !ID.test(body.id) ||
            typeof body.label !== "string" || !body.label.trim() || body.label.trim().length > 80)
            throw TypeError("Invalid account rename");
          await renameAccount(body.id, body.label.trim());
          return { renamed: body.id };
        }, "rename_account");
      } else if (route === "action" && req.method === "POST" && !url.search &&
        req.headers["content-type"]?.startsWith("text/plain")) {
        run(async () => {
          const command = JSON.parse(await readBody(req));
          if (!command || Object.keys(command).length !== 1 ||
            !["status", "ensure_key", "start", "login", "add_account"].includes(command.method))
            throw TypeError("Invalid Codex setup action");
          return setupAction(command.method);
        }, "setup_action");
      } else send(404, { value: null, error: report("panel_route", invalid("panel_route", "Unknown panel operation")) });
      return;
    }
    if (req.method !== "GET" || !Object.hasOwn(types, route) || url.search) {
      res.writeHead(404); res.end(); return;
    }
    res.setHeader("Access-Control-Allow-Origin", rendererOrigin);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", types[route]);
    void readFile(resolve(dist, route)).then(body => res.end(body), cause => {
      send(404, { value: null, error: report("read_panel_asset", cause) });
    });
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + server.address().port;
  panels.set(instanceId, { server, tasks, vendor, cancel: () => {
    closed = true;
    abort.abort();
  } });
  return { ready: true, url: `http://127.0.0.1:${server.address().port}${prefix}panel.html` };
}
export async function closeCodexSetupPanel(instanceId) {
  const panel = panels.get(instanceId);
  if (!panel) return { closed: true };
  panel.cancel();
  panel.server.closeAllConnections();
  await Promise.all([new Promise(done => panel.server.close(done)), ...panel.tasks.values(),panel.vendor?.close()]);
  if(panels.get(instanceId)===panel)panels.delete(instanceId);
  return { closed: true };
}

/** Host-owned status observation runs off the parent event loop. Its worker
 * reads DPAPI/local state and reports only a sanitized Result, never a key. */
function setupStatus() {
  return runWorker(spawnCodexWorker, {
    operation: "setup_status", workerData: { task: "setup_status" },
  });
}

/** Host-scoped owner. UI sends intent; this boundary owns setup policy and resources. */
export function createCodexApplication({ createGatewayImpl = createAccountService, runAction = runCodexSetupAction,
  readStatus = setupStatus, probe = probeCodexGatewayLive,
  openPanel = openCodexSetupPanel, closePanel = closeCodexSetupPanel, fetchImpl = fetch } = {}) {
  const errors = [];
  let gateway = null, mutation = Promise.resolve();
  const accountOnly = createGatewayImpl === createAccountService;
  const record = error => { errors.push(error); };
  const fail = (operation, message, causes = []) => ({ source: "codex_gateway", operation,
    type: causes.length ? "dependency_error" : "state_error", message, data: [], causes });
  const serial = task => {
    const result = mutation.then(task);
    mutation = result.then(() => undefined, () => undefined); // queue state only; caller retains the rejection
    return result;
  };
  async function startPanelGateway(suppliedKey = undefined) {
    if (gateway) return { running: true, verified: true, started: false, externallyManaged: false };
    const apiKey = suppliedKey ?? await runAction("local-key");
    if (!apiKey) throw fail("setup_start", "Create the Codex local credential first");
    if (!accountOnly) {
      const status = await probe({ key: apiKey });
      if (status.running) return { ...status, started: false, externallyManaged: true };
    }
    const next = createGatewayImpl({ apiKey, onError: record, fetchImpl });
    const value = await next.start();
    gateway = next;
    return { running: true, verified: true, started: true, externallyManaged: false,
      ...(accountOnly ? { selectedAccountId: value.selectedAccountId, hasCredentials: value.hasCredentials } :
        { connected: value.connected }) };
  }
  async function activateAccountService() {
    if (!accountOnly) return;
    await serial(async () => {
      if (gateway) return;
      const key = await runAction("local-key");
      if (key) await startPanelGateway(key);
    });
  }
  async function panelStatus() {
    if (!accountOnly || !gateway) return { ...await readStatus(), ownedByPanel: gateway !== null };
    const state = gateway.status();
    return { ...state, hasKey: true, authenticated: state.hasCredentials === true,
      authKnown: true, verified: true, ownedByPanel: true };
  }
  async function commandOnLiveGateway(operation, body) {
    if (accountOnly) throw fail(operation, "Codex account service is not started");
    const key = await runAction("local-key");
    if (!key) throw fail(operation, "Codex local credential is missing");
    const response = await fetchImpl(`http://127.0.0.1:${DEFAULT_PORT}/v1/accounts/${operation}`, {
      method: "POST", redirect: "error",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    let payload;
    try { payload = await response.json(); }
    catch (cause) { throw fail(operation, "Gateway không hỗ trợ quản lý tài khoản hoặc trả về dữ liệu không hợp lệ.", [
      normalize_error(cause, { source: "codex_gateway", operation: "parse_account_command" })]); }
    if (!response.ok || payload?.error) {
      if (is_hh_error(payload?.error)) throw payload.error;
      throw fail(operation, "Gateway hiện tại không hỗ trợ thao tác tài khoản. Cần cập nhật tiến trình gateway đang chạy.");
    }
    return payload.value;
  }
  async function panelAction(method) {
    switch (method) {
      case "ensure_key": return runAction("ensure-key");
      case "start": return startPanelGateway();
      case "status": return panelStatus();
      case "add_account": {
        await runAction("ensure-key");
        const state = await startPanelGateway();
        if (!state.verified) throw fail("add_account", "Gateway chưa sẵn sàng.", state.errors || []);
        break;
      }
      case "login": break;
      default: throw new TypeError("Unknown Codex panel action");
    }
    const response = gateway ? await gateway.beginLogin() : await commandOnLiveGateway("login");
    const link = new URL(response.authorize_url);
    if (link.protocol !== "https:" || link.hostname !== "auth.openai.com" ||
      link.pathname !== "/oauth/authorize" || link.username || link.password ||
      !link.searchParams.get("state") || !link.searchParams.get("code_challenge") ||
      link.searchParams.get("redirect_uri") !== "http://localhost:1455/auth/callback")
      throw fail("setup_login", "Untrusted Codex authorization URL");
    // OAuth creation is independent of opening a visible window. The renderer
    // invokes the generic Host-owned HTTPS opener; the URL remains copyable if
    // that OS operation fails. Never report success from worker-side spawn.
    return { authorize_url: link.href };
  }
  return {
    async shutdown() { for (const id of [...panels.keys()]) await closePanel(id); if (gateway) { await gateway.stop(); gateway=null; } },
    async request(operation, input = {}) {
      const request = { input };
      if (operation === "get_error") return errors.splice(0);
      try {
        switch (operation) {
          case "extension_models":
            // Model registration is the Host lifecycle entry. Importing this
            // module to provision the Native key has no activation side effect.
            try { await activateAccountService(); }
            catch (cause) { record(normalize_error(cause, { source: "codex_gateway", operation: "activate_account_service" })); }
            return { value: extensionModels(accountOnly ? vendorModelEndpoint() : undefined), error: null };
          case "describe": return { pluginId: "codex-gateway", entry: "panel.html" };
          case "open": {
            try { await activateAccountService(); }
            catch (cause) { record(normalize_error(cause, { source: "codex_gateway", operation: "activate_account_service" })); }
            return await openPanel(request.input.instanceId, request.input.rendererOrigin, {
            onError: record,
            getAccounts: async () => {
              if (gateway) return { ...gateway.status(), verified: true, ownedByPanel: true };
              const state = await readStatus();
              if (state.authKnown === false)
                throw fail("list_accounts", state.reason || "Không đọc được tài khoản Codex.", state.errors || []);
              return { ...state, ownedByPanel: false };
            },
            ...(accountOnly ? {
              readUsage: (id, signal) => serial(async () => {
                await startPanelGateway(); return gateway.readUsage(id, signal);
              }),
              resetUsage: (input, signal) => serial(async () => {
                await startPanelGateway(); return gateway.resetUsage(input, signal);
              }),
            } : {}),
            selectAccount: accountId => serial(async () => {
              await runAction("ensure-key");
              const state = await startPanelGateway();
              if (!state.verified) throw fail("select_account", "Gateway chưa sẵn sàng.", state.errors || []);
              // Selection is explicit, including when another process owns the gateway.
              return gateway ? gateway.selectAccount(accountId) : commandOnLiveGateway("select", { id: accountId });
            }),
            disconnectAccount: () => serial(async () => {
              const state = await startPanelGateway();
              if (!state.verified) throw fail("disconnect_account", "Gateway chưa sẵn sàng.", state.errors || []);
              return gateway ? gateway.disconnectAccount() : commandOnLiveGateway("disconnect");
            }),
            removeAccount: accountId => serial(async () => {
              const state = await startPanelGateway();
              if (!state.verified) throw fail("remove_account", "Gateway chưa sẵn sàng.", state.errors || []);
              return gateway ? gateway.removeAccount(accountId) : commandOnLiveGateway("remove", { id: accountId });
            }),
            renameAccount: (accountId, label) => serial(async () => {
              const state = await startPanelGateway();
              if (!state.verified) throw fail("rename_account", "Gateway chưa sẵn sàng.", state.errors || []);
              return gateway ? gateway.renameAccount(accountId, label) : commandOnLiveGateway("rename", { id: accountId, label });
            }),
            setupAction: method => serial(() => panelAction(method)),
          });
          }
          case "close": return await closePanel(request.input.instanceId);
          case "setup_status": return { ...await panelStatus(),
            oauthPending: gateway?.status().login_pending === true };
          case "setup_key": return await runAction("ensure-key");
          case "setup_start": return await serial(startPanelGateway);
          case "setup_login":
            if (accountOnly) await serial(startPanelGateway);
            return gateway ? await gateway.beginLogin() : await commandOnLiveGateway("login");
          case "setup_stop":
            if (!gateway) return { stopped: false, externallyManaged: true };
            await gateway.stop(); gateway = null;
            return { stopped: true, externallyManaged: false };
          case "setup_test": return await runAction("test");
          case "uninstall":
            if (gateway) { await gateway.stop(); gateway = null; }
            return { uninstalled: true, message: "Đã gỡ Codex Gateway" };
          case "start": {
            if (gateway) throw fail(operation, "Codex gateway already started");
            const apiKey = accountOnly ? (await runAction("local-key")) : undefined;
            const next = createGatewayImpl({ port: request.input?.port, onError: record, ...(accountOnly ? { apiKey, fetchImpl } : {}) });
            const value = await next.start(); gateway = next;
            return { value, error: null };
          }
          case "begin_login":
            if (!gateway) throw fail(operation, "Start gateway first");
            return { value: await gateway.beginLogin(), error: null };
          case "status": return { value: gateway?.status() || { running: false, connected: false }, error: null };
          case "stop":
            if (gateway) { await gateway.stop(); gateway = null; }
            return { value: { stopped: true }, error: null };
          default: throw new TypeError("Unknown plugin API id");
        }
      } catch (cause) {
        const error = normalize_error(cause, { source: "codex_gateway", operation });
        record(error);
        // These APIs have direct success-output schemas. Do not return a
        // { value, error } envelope as a successful payload: the plugin loader
        // would reject it as invalid output and hide the original failure.
        // Keep the HHError as the cause while preserving its message.
        if (operation !== "start" && operation !== "begin_login" && operation !== "status" && operation !== "stop")
          throw new Error(error.message, { cause: error });
        return { value: null, error };
      }
    },
  };
}
export const application = createCodexApplication();
// Host plugin owns every isolated worker task, its error identity and mandatory termination.
/** One task, one worker, one Result. This owner terminates it on every exit path. */
export function runWorker(spawnWorker, { operation, workerData, signal, timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    let worker, timer, settled = false;
    const failure = (type, message, data = []) => ({
      source: "codex_gateway", operation, type, message, data, causes: [],
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      // Keep error listeners until termination so a late worker error is owned.
      const cleanup = async () => {
        try {
          if (worker) await worker.terminate();
        } catch (cause) {
          const secondary = normalize_error(cause, { source: "codex_gateway", operation: "terminate_worker" });
          reject(error
            ? { ...failure("dependency_error", "Worker task and cleanup failed"), causes: [error, secondary] }
            : secondary);
          return;
        }
        if (error) reject(error);
        else resolve(value);
      };
      void cleanup();
    };
    const cancel = () => finish(failure("cancelled", "Codex worker task cancelled"));
    if (signal?.aborted) { cancel(); return; }
    try {
      worker = spawnWorker(workerData);
      timer = setTimeout(() => finish(failure("timeout_error", "Codex worker timed out", [{ timeout_ms: timeoutMs }])), timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      worker.once("message", reply => {
        if (reply && Object.hasOwn(reply, "value") && reply.error === null) finish(null, reply.value);
        else if (reply?.value === null && is_hh_error(reply.error)) finish(reply.error);
        else finish(failure("protocol_error", "Invalid Codex worker Result"));
      });
      worker.once("error", cause => finish(normalize_error(cause, { source: "codex_gateway", operation })));
      worker.once("exit", code => finish(failure("worker_error", "Codex worker exited before returning a Result", [{ exit_code: code }])));
    } catch (cause) { finish(normalize_error(cause, { source: "codex_gateway", operation })); }
  });
}

/** Direct Node entrypoint: account service only, never a legacy inference server. */
async function runCodexCli() {
if (process.argv.includes("--generate-key")) {
  console.log(randomBytes(32).toString("base64url"));
  process.exit(0);
}

const start = await application.request("start", {});
if (start.error) {
  console.error(JSON.stringify(start.error, null, 2));
  process.exitCode = 1;
} else {
  // No inference listener keeps this process alive. A referenced MessagePort
  // holds the CLI lifecycle without periodic wakeups.
  const lifetime = new MessageChannel();
  lifetime.port1.on("message", () => {});
  lifetime.port1.ref();
  console.log("Codex account service running; inference is owned by Vendor:", vendorModelEndpoint());
  console.log("HH credential ID: codex-gateway/local");
  if (process.argv.includes("--login")) {
    const login = await application.request("begin_login", {});
    if (login.error) {
      console.error(JSON.stringify(login.error, null, 2));
    } else {
      console.log("Open this URL in a browser to add a Codex account:");
      console.log(login.value.authorize_url);
    }
  } else {
    console.log(start.value.selectedAccountId ? "Saved account selection restored." : "No account selected; use the extension panel to select one.");
  }
  let exiting = false;
  const close = async () => {
    if (exiting) return;
    exiting = true;
    const result = await application.request("stop", {});
    lifetime.port1.close();
    lifetime.port2.close();
    if (result.error) console.error(JSON.stringify(result.error, null, 2));
    process.exit(result.error ? 1 : 0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

}

export { CODEX, DEFAULT_DATA_DIR, DEFAULT_PORT, USAGE_URL, normalizeCodexUsage, validateResetRequest };

// The standalone quota worker composes canonical error normalization with the
// shared live-gateway quota operations, preserving the existing exported API.
export async function fetchCodexUsage(options = {}) { return fetchQuota(options, normalize_error); }
export async function readOwnedCodexUsage(options = {}) { return readOwnedQuota(options, normalize_error); }
export async function ownedCodexReset(options) { return ownedResetQuota(options, normalize_error, is_hh_error); }
const jsonRequest = (url, options, fetchImpl, envelope = false) =>
  requestQuota(url, options, fetchImpl, envelope, normalize_error, is_hh_error);
const ACCOUNT_ID = /^[a-f0-9]{64}$/;

/** Panel worker talks to the live gateway instead of reading a stale OAuth vault snapshot. */
export async function readCodexUsage({ fetchImpl = fetch, key, accountId, port = DEFAULT_PORT, signal } = {}) {
  const localKey = key === undefined ? readLocalApiKey() : key;
  if (!localKey) throw quotaFailure("authentication_error", "Chưa có khóa gateway. Hoàn tất cài đặt Codex trước.");
  if (accountId != null && !ACCOUNT_ID.test(accountId))
    throw quotaFailure("validation_error", "Invalid Codex account ID");
  const url = new URL(`http://127.0.0.1:${port}/v1/usage`);
  if (accountId != null) url.searchParams.set("accountId", accountId);
  let response;
  try {
    response = await fetchImpl(url.href, { method: "GET", redirect: "error",
      headers: { Authorization: `Bearer ${localKey}`, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000) });
  } catch (cause) {
    throw quotaFailure("network_error", "Không kết nối được gateway để đọc Usage.", [], [
      normalize_error(cause, { source: "codex_gateway", operation: "request_gateway_usage" }),
    ]);
  }
  let reply;
  try { reply = await response.json(); }
  catch (cause) { throw quotaFailure("protocol_error", "Gateway không trả JSON Usage hợp lệ.", [], [
    normalize_error(cause, { source: "codex_gateway", operation: "parse_gateway_usage" }),
  ]); }
  if (!response.ok || reply?.error) {
    if (is_hh_error(reply?.error)) throw reply.error;
    throw quotaFailure("http_error", `Gateway không đọc được Usage (HTTP ${response.status}).`,
      [{ status_code: response.status, body_redacted: true }]);
  }
  if (!reply?.value || typeof reply.value.fetchedAt !== "number")
    throw quotaFailure("protocol_error", "Gateway không trả dữ liệu Usage hợp lệ.");
  return reply.value;
}

/** Usage owns its explicit failure envelope; the isolated worker only
 * delivers the resulting immutable receipt to the panel. */
export async function readCodexUsageWorkerResult(accountId) {
  try { return { value: await readCodexUsage({ accountId }), error: null }; }
  catch (cause) { return { value: null,
    error: normalize_error(cause, { source: "codex_gateway", operation: "read_usage" }) }; }
}

/** Worker calls the authenticated loopback gateway, never reads the OAuth vault. */
export async function requestCodexReset({ accountId, consume = false, requestId, creditId, fetchImpl = fetch, key, port = DEFAULT_PORT, signal }) {
  validateResetRequest(accountId, consume, requestId, creditId);
  const localKey = key === undefined ? readLocalApiKey() : key;
  if (!localKey) throw fail("authentication_error", "Chưa có khóa gateway.");
  const url = new URL(`http://127.0.0.1:${port}/v1/resets` + (consume ? "/consume" : ""));
  url.searchParams.set("accountId", accountId);
  const reply = await jsonRequest(url.href, { method: consume ? "POST" : "GET",
    headers: { Authorization: `Bearer ${localKey}`, "Content-Type": "application/json", Accept: "application/json" },
    ...(consume ? { body: JSON.stringify({ requestId, creditId }) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
  }, fetchImpl, true);
  if (is_hh_error(reply?.error)) throw reply.error;
  if (reply?.error !== null || !reply?.value) throw fail("protocol_error", "Gateway trả kết quả đặt lại không hợp lệ.");
  return reply.value;
}

/** Reset provider owns validation/error normalization; its worker preserves
 * process isolation and sends only the exact outcome receipt. */
export async function requestCodexResetWorkerResult(input) {
  try { return { value: await requestCodexReset(input), error: null }; }
  catch (cause) { return { value: null,
    error: normalize_error(cause, { source: "codex_gateway", operation: "banked_reset" }) }; }
}

// The local DPAPI credential is the sole key used to authenticate the quota client.
const FILENAME = "local_key.dpapi";

function windowsPowerShell(script, directory, input) {
  if (process.platform !== "win32") {
    throw new Error("Persistent local gateway key currently requires Windows DPAPI");
  }
  try { return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, HH_GATEWAY_KEY_DIR: directory },
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4096,
  }); } catch (cause) {
    // execFileSync may embed stdout (the decrypted key) in Error/output.
    // Capture safe native facts here, before any generic error serialization.
    throw { source: "codex_gateway", operation: input === undefined ? "read_local_key" : "write_local_key",
      type: "system_error", message: "Windows DPAPI operation failed",
      data: [{ api: "execFileSync", path: join(directory, FILENAME), executable: "powershell.exe",
        code: cause.code ?? null, errno: cause.errno ?? null, syscall: cause.syscall ?? null,
        exit_code: cause.status ?? null, signal: cause.signal ?? null,
        redacted_fields: ["stdout", "stderr", "output", "message", "spawnargs"] }], causes: [] };
  }
}

export function readLocalApiKey(directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR) {
  if (!existsSync(join(directory, FILENAME))) return null;
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $path = Join-Path $env:HH_GATEWAY_KEY_DIR 'local_key.dpapi'
    $bytes = [IO.File]::ReadAllBytes($path)
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain)) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  const key = windowsPowerShell(script, directory);
  if (key.length < 32) throw new Error("Stored Codex gateway API key is invalid");
  return key;
}

export async function writeLocalApiKey(apiKey, directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR) {
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Codex gateway API key must have at least 32 characters");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // The secret is supplied on stdin, never in process arguments, shell
  // history, environment variables or a plaintext file.
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $key = [Console]::In.ReadToEnd()
    $plain = [Text.Encoding]::UTF8.GetBytes($key)
    try {
      $sealed = [System.Security.Cryptography.ProtectedData]::Protect(
        $plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
      $path = Join-Path $env:HH_GATEWAY_KEY_DIR 'local_key.dpapi'
      [IO.File]::WriteAllBytes($path, $sealed)
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  windowsPowerShell(script, directory, apiKey);
}


const SIGNATURE = "codex-gateway/local";

/** The isolated setup-action worker delegates to the credential owner. It
 * retains the same explicit action whitelist and six-field failure envelope;
 * no DPAPI read, credential bytes, or response test runs in the Host thread. */
export function runSetupActionWorkerResult(action) {
  const work = () => {
    switch (action) {
      case "ensure-key": return ensureLocalCredential();
      case "local-key": return readLocalApiKey();
      case "test": return testCodexResponse();
      default: throw Error("Unsupported Codex setup action");
    }
  };
  return Promise.resolve().then(work).then(
    value => ({ value, error: null }),
    cause => ({ value: null,
      error: normalize_error(cause, { source: "codex_gateway", operation: action || "setup_action" }),
    }),
  );
}

export async function storeHarnessCredential(apiKey) {
  const { executable, args } = readCredentialCommand();
  return new Promise((resolveDone, reject) => {
    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 20000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", cause => reject(normalize_error(cause, {
      source: "codex_gateway", operation: "store_harness_credential",
    })));
    child.stdin.on("error", cause => reject(normalize_error(cause, {
      source: "codex_gateway", operation: "write_credential_stdin",
    })));
    child.on("close", (code) => {
      let packet;
      try { packet = JSON.parse(stdout); }
      catch {
        // stdout/stderr may contain secret output from a malfunctioning executable.
        reject({ source: "codex_gateway", operation: "store_harness_credential", type: "protocol_error",
          message: "Credential executable returned invalid JSON", data: [{ api: "credential", path: executable,
            exit_code: code, stderr_present: !!stderr, redacted_fields: ["stdout", "stderr", "parse_message"] }], causes: [] });
        return;
      }
      if (code !== 0 || packet.error?.type !== "success" || packet.value !== true) {
        reject(is_hh_error(packet.error) ? packet.error : {
          source: "codex_gateway", operation: "store_harness_credential", type: "protocol_error",
          message: "Windows credential store rejected codex-gateway/local",
          data: [{ api: "credential", path: executable, exit_code: code, stderr_present: !!stderr }], causes: [],
        });
        return;
      }
      resolveDone();
    });
    // The API key stays in memory and process stdin, not command-line flags.
    child.stdin.end(JSON.stringify({ operation: "set", signature: SIGNATURE, value: apiKey }));
  });
}

export async function ensureLocalCredential() {
  const directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR;
  const existing = readLocalApiKey(directory);
  if (existing) return { created: false, credential_id: SIGNATURE };
  const apiKey = randomBytes(32).toString("base64url");
  await writeLocalApiKey(apiKey, directory);
  await storeHarnessCredential(apiKey);
  if (readLocalApiKey(directory) !== apiKey)
    throw new Error("Local gateway credential round-trip failed");
  return { created: true, credential_id: SIGNATURE };
}

export async function rotate() {
  const directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR;
  const previous = join(directory, "oauth.enc.json");
  if (existsSync(previous)) {
    const archived = join(directory, "oauth.enc.json.backup-" + Date.now() + ".json");
    await rename(previous, archived);
    console.log("Previous encrypted OAuth credentials backed up:", archived);
  }

  const apiKey = randomBytes(32).toString("base64url");
  await writeLocalApiKey(apiKey, directory);
  await storeHarnessCredential(apiKey);
  // Verify that a new process will obtain the exact same secret.
  if (readLocalApiKey(directory) !== apiKey) {
    throw new Error("DPAPI round-trip verification failed");
  }
  console.log("Codex gateway local key generated (256 bits); stored in Windows DPAPI.");
  console.log("Harness credential synchronized:", SIGNATURE);
  console.log("No API key was printed or passed in command-line arguments.");
}

/** The credential Public owner handles CLI command outcomes and preserves the
 * original structured cause. The executable entry only selects this owner. */
export function runLocalKeyCommand(args: readonly string[]) {
  if (args.includes("--rotate")) {
    return rotate().catch(cause => {
      console.error(JSON.stringify(normalize_error(cause,
        { source: "codex_gateway", operation: "rotate_key" }), null, 2));
      process.exitCode = 1;
    });
  }
  if (args.includes("--ensure")) {
    return ensureLocalCredential().then(result =>
      console.log(result.created ? "Created Codex local credential" : "Codex local credential reused"))
      .catch(cause => {
        console.error(JSON.stringify(normalize_error(cause,
          { source: "codex_gateway", operation: "ensure_key" }), null, 2));
        process.exitCode = 1;
      });
  }
  console.error("Usage: node plugins/codex_gateway/dist/setup-local-key.mjs --ensure|--rotate");
  process.exitCode = 2;
}


/** The local credential owner obtains the key exactly once before asking the
 * gateway protocol owner to perform its read-only network probe. */
export async function probeCodexGateway({ fetchImpl = fetch, key } = {}) {
  const credential = key === undefined ? readLocalApiKey() : key;
  return probeCodexGatewayLive({ fetchImpl, key: credential,
    normalizeError: normalize_error, isHHError: is_hh_error });
}

/** Explicitly user-triggered Responses smoke test. Never run from panel
 * mounting, status refresh, registration or extension installation.
 * Stream completion is required; simply listing models is not proof. */
export async function testCodexResponse({ fetchImpl = fetch, key } = {}) {
  const fail = (type, message, data = [], causes = []) => ({ source: "codex_gateway",
    operation: "test_response", type, message, data, causes });
  let reader;
  try {
    const credential = key === undefined ? readLocalApiKey() : key;
    if (!credential) throw fail("authentication_error", "Chưa có khóa gateway cục bộ.");
    const reply = await fetchImpl(vendorModelEndpoint(), {
      method: "POST", redirect: "error",
      headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ model: "codex/gpt-5.6-sol", input: "Trả lời ngắn gọn: Codex OK.",
        tools: [], stream: true, store: false }),
    });
    if (!reply.ok) {
      const body = await reply.text();
      let payload;
      try { payload = JSON.parse(body); } catch { /* HTTP body remains in structured data. */ }
      if (is_hh_error(payload?.error)) throw payload.error;
      throw fail("http_error", "Codex Gateway trả HTTP " + reply.status + "; chưa có phản hồi hoàn tất.",
        [{ status_code: reply.status, body }]);
    }
    if (!reply.body) throw fail("protocol_error", "Codex Gateway chưa gửi stream.");
    reader = reply.body.getReader();
    const decoder = new TextDecoder();
    let data = "", length = 0, terminal = "";
    const event = frame => {
      const json = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!json || json === "[DONE]") return;
      const payload = JSON.parse(json);
      if (["response.failed", "response.incomplete", "error"].includes(payload.type)) {
        if (is_hh_error(payload.error)) throw payload.error;
        throw fail("provider_error", "Codex chưa hoàn tất phản hồi (" + payload.type + ").", [payload]);
      }
      if (payload.type === "response.completed") terminal = payload.type;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 1_000_000) throw fail("protocol_error", "Phản hồi thử vượt dung lượng cho phép.", [{ limit_bytes: 1000000 }]);
      data += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(data)) !== null) {
        event(data.slice(0, match.index)); data = data.slice(match.index + match[0].length);
      }
    }
    data += decoder.decode();
    if (data.trim()) event(data);
    if (terminal !== "response.completed") throw fail("protocol_error", "Chưa xác nhận Codex hoàn tất phản hồi (không có terminal event).");
    return { ok: true, message: "Codex đã hoàn thành một lượt Responses thực tế (response.completed).", errors: [] };
  } catch (cause) {
    let error = normalize_error(cause, { source: "codex_gateway", operation: "test_response" });
    if (reader) {
      try { await reader.cancel(); }
      catch (cleanup) { error = fail("dependency_error", "Responses test and cleanup failed", [], [error,
        normalize_error(cleanup, { source: "codex_gateway", operation: "cancel_test_reader" })]); }
    }
    // Legacy diagnostic flags remain compatible; every failure also carries HHError.
    return { ok: false, message: error.message, errors: [error] };
  } finally { reader?.releaseLock(); }
}

/** OAuth state from locally encrypted credentials. No access/refresh token,
 * account identifier, or encrypted blob crosses the renderer boundary. */
export async function readCodexAuthState({ key: suppliedKey } = {}) {
  let key;
  try { key = suppliedKey === undefined ? readLocalApiKey() : suppliedKey; }
  catch (cause) { return { hasKey: false, authenticated: false, authKnown: false,
    reason: "Không đọc được khóa Codex lưu bằng DPAPI.",
    errors: [normalize_error(cause, { source: "codex_gateway", operation: "read_local_key" })] }; }
  if (!key) return { hasKey: false, authenticated: false, authKnown: true, errors: [] };
  try {
    const manager = createCredentialManager({ localApiKey: key, dataDir:
      process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR, normalizeError: normalize_error });
    await manager.load();
    const info = manager.status();
    return { hasKey: true, authenticated: info.connected === true,
      authKnown: true, expiresAt: Number.isFinite(info.expires_at) ? info.expires_at : null,
      selectedAccountId: info.selectedAccountId, hasCredentials: info.hasCredentials,
      activeAccountId: info.activeAccountId, accounts: info.accounts, errors: [] };
  } catch (cause) {
    return { hasKey: true, authenticated: false, authKnown: false,
      reason: "Không giải mã được phiên OAuth đã lưu. Không tự tạo lại khóa.",
      errors: [normalize_error(cause, { source: "codex_gateway", operation: "read_auth_state" })] };
  }
}

/** Shared-key status probe for the isolated setup-status worker. Read DPAPI
 * exactly once in that worker and return only a sanitized result to its parent;
 * neither the secret nor a credential manager crosses the process boundary. */
export async function collectCodexSetupStatus() {
  let key;
  try { key = readLocalApiKey(); }
  catch (cause) {
    const error = normalize_error(cause, { source: "codex_gateway", operation: "read_local_key" });
    return { hasKey: false, authenticated: false, authKnown: false,
      running: false, verified: false, reason: error.message, errors: [error] };
  }
  const auth = await readCodexAuthState({ key });
  // The inactive account service reports its own status, not a legacy
  // inference probe using the Native/vault key. Vendor is a separate owner.
  return { ...auth, running: false, verified: false };
}

/** The status provider owns failure context; its thread only forwards a
 * structured-clone-safe Result to the Host. */
export async function collectCodexSetupStatusResult() {
  try { return { value: await collectCodexSetupStatus(), error: null }; }
  catch (cause) { return { value: null,
    error: normalize_error(cause, { source: "codex_gateway", operation: "setup_status" }) }; }
}


if (!isMainThread) {
  // The exact same Public owner dispatches both isolated worker protocols.
  // OAuth and DPAPI still run off the Host thread; no fallback DOM path exists.
  const work = workerData?.kind === "quota"
    ? workerData.task === "read_usage"
      ? readCodexUsageWorkerResult(workerData.accountId)
      : workerData.task === "banked_reset"
        ? requestCodexResetWorkerResult(workerData)
        : Promise.resolve({ value: null, error: {
            source: "codex_gateway", operation: "quota_worker", type: "protocol_error",
            message: "Unknown quota worker task", data: [], causes: [],
          } })
    : workerData?.task === "setup_action"
      ? runSetupActionWorkerResult(workerData.action)
      : workerData?.task === "setup_status"
        ? collectCodexSetupStatusResult()
        : Promise.resolve({ value: null, error: {
            source: "codex_gateway", operation: "credential_worker", type: "protocol_error",
            message: "Unknown credential worker task", data: [], causes: [],
          } });
  void work.then(reply => parentPort?.postMessage(reply))
    .finally(() => parentPort?.close());
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (basename(process.argv[1]) === "setup-local-key.mjs")
    await runLocalKeyCommand(process.argv);
  else await runCodexCli();
}

// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input) { return application.request("open", input); }
export function closeApplicationPanel(instanceId) { return application.request("close", {instanceId}); }
export function applicationModels() { return application.request("extension_models", {}); }
export function stopApplication() { return application.shutdown(); }
