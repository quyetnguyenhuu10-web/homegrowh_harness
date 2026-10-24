/* Homegrowh-owned extension worker. No Chat On Steroids IPC, native messaging,
 * account cookies, page API interception or third-party local endpoints. */
const DEFAULT_CONTROL_PORT = 20133;
const ALLOWED_CONTROL_PORTS = new Set([DEFAULT_CONTROL_PORT, 20137]);
const active = new Map();
const sending = new Set();
const chains = new Map();
let running = false;
let recovering = false;
let lastRecoveryAt = 0;
const ACTIVE_RECOVERY_INTERVAL_MS = 12_000;
// CoS-compatible automatic discovery/pairing: no pasted bearer in popup.
// One promise prevents multiple simultaneous tabs rotating/overwriting tokens.
let pairing = null;
let lastPair = null;

async function pair(staleToken = null) {
  if (pairing) return pairing;
  // Two queued MV3 tasks can enter after a very fast /pair has already
  // completed. Reuse the newest worker-owned credential instead of issuing a
  // second request; only an explicit rejected bearer invalidates the cache.
  if (lastPair && lastPair.token !== staleToken) return lastPair;
  pairing = (async () => {
    const { controlPort } = await chrome.storage.local.get("controlPort");
    const port = ALLOWED_CONTROL_PORTS.has(controlPort) ? controlPort : DEFAULT_CONTROL_PORT;
    const base = `http://127.0.0.1:${port}`;
    const helloResponse = await fetch(base + "/v1/hello", { cache: "no-store" });
    const hello = await helloResponse.json();
    if (!helloResponse.ok || hello.app !== "homegrowh-web-bridge" ||
        hello.protocol !== 1 || hello.autoPair !== true)
      throw Error("Homegrowh Control API identity or pairing protocol mismatch");
    if (hello.sendProtocol !== 2)
      throw Error("Homegrowh backend is older than this extension: restart start:owned before sending");
    const response = await fetch(base + "/v1/pair", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: "{}",
      cache: "no-store" });
    const value = await response.json();
    if (!response.ok || value.ok !== true ||
        !/^[A-Za-z0-9_-]{40,128}$/.test(value.token ?? ""))
      throw Error("Homegrowh automatic Chrome pairing was refused");
    await chrome.storage.local.set({ bridgeToken: value.token, controlPort: port });
    lastPair = { port, token: value.token };
    return lastPair;
  })().finally(() => { pairing = null; });
  return pairing;
}

async function control(path, body) {
  let { bridgeToken, controlPort } =
    await chrome.storage.local.get(["bridgeToken", "controlPort"]);
  if (!bridgeToken) {
    const paired = await pair();
    bridgeToken = paired.token; controlPort = paired.port;
  }
  // Never accept an arbitrary host/URL from page content. Only two explicit
  // loopback ports are permitted; the old one remains the default.
  const port = ALLOWED_CONTROL_PORTS.has(controlPort)
    ? controlPort : DEFAULT_CONTROL_PORT;
  let response, result;
  try {
    response = await fetch(`http://127.0.0.1:${port}` + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${bridgeToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
    });
    // A definitive 401 means the saved browser bearer was revoked or belongs
    // to a previous backend installation. A connection failure is ambiguous
    // and must NEVER trigger a resend of the browser task.
    if (response.status === 401) {
      const paired = await pair(bridgeToken);
      if (paired.port !== port) throw Error("Pairing changed Control API port");
      response = await fetch(`http://127.0.0.1:${port}` + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${paired.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
      });
    }
    result = await response.json();
  } catch (error) {
    // A localhost restart or broken response is NOT proof that the browser
    // model turn failed. The watcher retries its same immutable message; it
    // must not emit /v1/fail or release the active MCP tool-order barrier.
    throw Error(`Homegrowh Control API temporarily unreachable: ${error.message}`);
  }
  if ([502, 503, 504].includes(response.status))
    throw Error(`Homegrowh Control API temporarily unreachable: HTTP ${response.status}`);
  if (!response.ok) throw Error(result.error || `HTTP ${response.status}`);
  return result;
}

function inOrder(id, work) {
  const current = chains.get(id) || Promise.resolve();
  const next = current.catch(() => {}).then(work);
  chains.set(id, next);
  void next.finally(() => { if (chains.get(id) === next) chains.delete(id); }).catch(() => {});
  return next;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// tabs.sendMessage may successfully reach an outdated/unresponsive listener and
// return undefined, even after the new script was injected. Use a direct,
// isolated-world execution result for both readiness and task delivery. MAIN
// world page JS cannot access the isolated adapter. Restrict both operations
// to the top frame of the verified chatgpt.com tab.
async function bridgeScriptReady(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: "ISOLATED",
    func: () => globalThis.__homegrowhWebBridge?.version === 3 &&
      typeof globalThis.__homegrowhWebBridge?.dispatch === "function",
  });
  return frames?.length === 1 && frames[0].frameId === 0 &&
    frames[0].result === true;
}

// Reloading an unpacked MV3 extension does not install declarative content
// scripts into tabs already open. A newly created tab may still be loading.
// Install explicitly only if the live adapter probe fails, to avoid retiring
// an existing watcher during an in-flight assistant turn.
async function waitForContent(tabId) {
  let injected = false;
  for (let attempt = 0;; attempt++) {
    try {
      if (await bridgeScriptReady(tabId)) return;
    } catch { /* A loading tab may not yet allow an isolated-world probe. */ }
    if (!injected && attempt >= 2) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url?.startsWith("https://chatgpt.com/")) {
          await chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] }, files: ["terminal-main.js"], world: "MAIN",
          });
          await chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            files: ["vendor/chat-on-steroids-dom.js", "chatgpt-dom.js", "content.js"],
            world: "ISOLATED",
          });
          injected = true;
          if (await bridgeScriptReady(tabId)) return;
        } else if (tab.status === "complete") {
          throw Error("Selected tab is not a ChatGPT conversation");
        }
      } catch (error) {
        if (/No tab with id|Selected tab is not a ChatGPT conversation/i.test(error?.message))
          throw error;
        // Navigation or a still-loading document may reject injection.
        // Keep waiting; elapsed time alone never invalidates an input.
      }
    }
    await sleep(750);
  }
}

async function messageToTab(tabId, payload) {
  await waitForContent(tabId);
  // Invoke the exact verified adapter in the top-frame isolated world. Chrome
  // returns the function result, not an arbitrary runtime.onMessage listener's
  // response. A Send click can succeed even if navigation destroys its reply:
  // NEVER retry bridge-send after an ambiguous execution outcome.
  const frames = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: "ISOLATED",
    func: message => {
      const bridge = globalThis.__homegrowhWebBridge;
      if (bridge?.version !== 3 || typeof bridge.dispatch !== "function")
        throw Error("ChatGPT adapter disappeared before dispatch");
      return bridge.dispatch(message);
    },
    args: [payload],
  });
  if (frames?.length !== 1 || frames[0].frameId !== 0)
    throw Error("ChatGPT adapter dispatch returned no top-frame result");
  if (frames[0].error) {
    const detail = frames[0].error.message ?? String(frames[0].error);
    throw Error(`ChatGPT adapter execution failed: ${detail}`);
  }
  if (frames[0].result === undefined)
    throw Error("ChatGPT adapter returned no dispatch result");
  return frames[0].result;
}

function chatRoute(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== "https://chatgpt.com") return null;
    const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(parsed.pathname);
    return match?.[1]?.toLowerCase() ?? null;
  } catch { return null; }
}

async function getTaskTab(task, preferredTabId) {
  // Every continued browser session requires a confirmed conversation route,
  // even when an old tab ID still exists. Otherwise a tab switched manually
  // to a new chat could accept the next Harness prompt.
  if (task.hasAcceptedTurn && !chatRoute(task.pageUrl))
    throw Error("Cannot recover the confirmed ChatGPT conversation route; no Send was attempted");
  const { sessionTabs = {} } = await chrome.storage.local.get("sessionTabs");
  const previous = preferredTabId ?? sessionTabs[task.sessionId];
  if (Number.isInteger(previous)) {
    let tab = null;
    try {
      tab = await chrome.tabs.get(previous);
    } catch {
      if (preferredTabId !== undefined) throw Error("Prepared browser tab no longer exists; refusing Send");
    }
    if (tab) {
      const expected = chatRoute(task.pageUrl);
      if (tab.url?.startsWith("https://chatgpt.com/") &&
          (!expected || chatRoute(tab.url) === expected)) return tab;
      if (preferredTabId !== undefined)
        throw Error("Prepared browser document navigated away; refusing Send");
    }
  }
  // A tab that contained an already accepted turn may no longer exist.
  // Never silently send the next Harness turn into unrelated New Chat.
  const url = task.pageUrl?.startsWith("https://chatgpt.com/") ? task.pageUrl : "https://chatgpt.com/";
  const tab = await chrome.tabs.create({ url, active: true });
  await chrome.storage.local.set({ sessionTabs: { ...sessionTabs, [task.sessionId]: tab.id } });
  return tab;
}

async function dispatch(task) {
  if (sending.has(task.id) || active.has(task.id)) return;
  sending.add(task.id);
  let protocolReady = false;
  try {
    const { taskStates = {} } = await chrome.storage.local.get("taskStates");
    if (taskStates[task.id] && taskStates[task.id].phase !== "preparing") {
      // A service-worker restart is not permission to submit the same prompt
      // again. Recover a previously dispatched turn without a duplicate send.
      if (taskStates[task.id].phase === "submitted") {
        await control("/v1/receipt", { inputId: task.id, owner: taskStates[task.id].owner,
          messageId: taskStates[task.id].messageId,
          conversationId: taskStates[task.id].conversationId, url: taskStates[task.id].url });
        active.set(task.id, taskStates[task.id]);
        await messageToTab(taskStates[task.id].tabId,
          { type: "bridge-watch", taskId: task.id, knownIds: taskStates[task.id].knownIds,
            knownNativeIds: taskStates[task.id].knownNativeIds,
            baselineTurnKey: taskStates[task.id].baselineTurnKey,
            expectedTurnKey: taskStates[task.id].expectedTurnKey,
            nativeBaselineAvailable: taskStates[task.id].nativeBaselineAvailable,
            revision: taskStates[task.id].revision });
      }
      // A previous worker may have crashed between claiming and clicking
      // Send. A claimed input is not authorization to send a second copy.
      return;
    }
    // CoS-style protocol handshake before touching Chrome's composer:
    // avoids putting a prompt into a browser when a still-running old Node
    // backend cannot honor the durable beforeSend authorization.
    const version = await control("/v1/send-protocol");
    if (version.sendProtocol !== 2)
      throw Error("Homegrowh backend must be restarted for native Send protocol v2");
    protocolReady = true;
    const tab = await getTaskTab(task, taskStates[task.id]?.tabId);
    // A new tab may not have a mounted adapter yet. Wait for it BEFORE taking
    // the durable delivery claim. Elapsed time alone cannot expire a claim or
    // authorize a second Send click.
    await waitForContent(tab.id);
    const owner = taskStates[task.id]?.owner ?? crypto.randomUUID();
    if (taskStates[task.id] && (taskStates[task.id].owner !== owner ||
        taskStates[task.id].tabId !== tab.id))
      throw Error("Stale browser preparation owner");
    // WAL precedes /claim: a restart can retry PREPARATION but never an
    // authorized click. CoS separates these two checkpoints for this reason.
    const claims = (await chrome.storage.local.get("taskStates")).taskStates || {};
    claims[task.id] = { tabId: tab.id, sessionId: task.sessionId, owner, phase: "preparing" };
    await chrome.storage.local.set({ taskStates: claims });
    await control("/v1/claim", { inputId: task.id, owner });
    const reply = await messageToTab(tab.id, { type: "bridge-send", taskId: task.id, text: task.text });
    if (!reply?.submitted) throw Error(reply?.error ?? "The ChatGPT composer rejected the request");
    const state = { tabId: tab.id, sessionId: task.sessionId, phase: "submitted",
      owner, messageId: reply.messageId, conversationId: reply.conversationId,
      knownIds: reply.knownIds, knownNativeIds: reply.knownNativeIds,
      baselineTurnKey: reply.baselineTurnKey,
      expectedTurnKey: reply.expectedTurnKey ?? null,
      nativeBaselineAvailable: reply.nativeBaselineAvailable,
      url: reply.url, revision: 0 };
    const states = (await chrome.storage.local.get("taskStates")).taskStates || {};
    await chrome.storage.local.set({ taskStates: { ...states, [task.id]: state } });
    await control("/v1/receipt", { inputId: task.id, owner,
      messageId: reply.messageId, conversationId: reply.conversationId, url: reply.url });
    active.set(task.id, state);
    // Sending is a separate, durable phase from observing. If this message
    // fails after the browser click, never resend the human prompt. The
    // recovery loop can reattach the watcher to the already-submitted turn.
    await messageToTab(tab.id, { type: "bridge-watch", taskId: task.id,
      knownIds: state.knownIds, knownNativeIds: state.knownNativeIds,
      baselineTurnKey: state.baselineTurnKey,
      expectedTurnKey: state.expectedTurnKey,
      nativeBaselineAvailable: state.nativeBaselineAvailable,
      revision: state.revision }, 2).catch(() => {});
  } catch (error) {
    // Do not retry a prompt whose click might already have reached ChatGPT.
    // Fail visibly rather than risk sending duplicate user messages.
    const existing = (await chrome.storage.local.get("taskStates")).taskStates?.[task.id];
    // A stale/unavailable backend must NOT consume a queued user message.
    // It has never reached a composer or native Send; keep it for restart.
    const { bridgeDiagnostics = {} } = await chrome.storage.local.get("bridgeDiagnostics");
    await chrome.storage.local.set({ bridgeDiagnostics: { ...bridgeDiagnostics,
      [task.id]: { watching: false, error: error.message, checkedAt: Date.now() } } });
    if (protocolReady && (!existing || existing.phase === "preparing"))
      await control("/v1/fail", { inputId: task.id, message: error.message }).catch(() => {});
  } finally { sending.delete(task.id); }
}

// A ChatGPT submission can navigate / -> /c/<id> without a full tab reload.
// Chrome emits tabs.onUpdated(changeInfo.url) for SPA navigation, not necessarily
// tabs.onUpdated(status=complete). Reattach to the same pending turn; NEVER
// re-click Send or enqueue a second prompt as part of recovery.
async function recoverSubmitted({ tabId } = {}) {
  if (recovering) return;
  recovering = true;
  try {
    const { taskStates = {} } = await chrome.storage.local.get("taskStates");
    const health = {};
    for (const [taskId, state] of Object.entries(taskStates)) {
      if (tabId !== undefined && state.tabId !== tabId) continue;
      // An in-flight Send from this worker still owns its authorization. Only
      // a retired worker's WAL needs the recovery transaction.
      if (sending.has(taskId)) continue;
      if (state.phase === "preparing") {
        try {
          const { task } = await control("/v1/recover",
            { inputId: taskId, owner: state.owner });
          await dispatch(task);
          health[taskId] = { recoveredPreparation: true, checkedAt: Date.now() };
        } catch (error) {
          health[taskId] = { recovering: false, error: error.message, checkedAt: Date.now() };
        }
        continue;
      }
      if (state.phase === "dispatching" || state.phase === "recovering") {
        try {
          let task;
          let needsPreclickRecovery = state.phase === "recovering";
          if (!needsPreclickRecovery) {
            try {
              ({ task } = await control("/v1/reconcile",
                { inputId: taskId, owner: state.owner }));
            } catch {
              needsPreclickRecovery = true;
            }
          }
          if (needsPreclickRecovery) {
            // A confirmed attempted-unresolved backend has NOT authorized a
            // click. Rotate the native owner before re-entering CoS Send, so
            // any late request from the old worker is fenced off.
            const replacement = state.nextOwner ?? crypto.randomUUID();
            if (!state.nextOwner) {
              // WAL first: after an HTTP ACK loss the new owner can still be
              // discovered without sending again or minting a third owner.
              const pending = (await chrome.storage.local.get("taskStates")).taskStates || {};
              pending[taskId] = { ...state, phase: "recovering", nextOwner: replacement };
              await chrome.storage.local.set({ taskStates: pending });
            }
            let prepared;
            try {
              prepared = await control("/v1/recover",
                { inputId: taskId, owner: state.owner, nextOwner: replacement });
            } catch {
              // The first recovery may have rotated the owner but lost its
              // HTTP reply. Checking the new owner is read-only and safe.
              prepared = await control("/v1/recover",
                { inputId: taskId, owner: replacement });
            }
            const updated = (await chrome.storage.local.get("taskStates")).taskStates || {};
            const { nextOwner: _pendingOwner, ...clean } = state;
            updated[taskId] = { ...clean, owner: replacement, phase: "preparing" };
            await chrome.storage.local.set({ taskStates: updated });
            await dispatch(prepared.task);
            health[taskId] = { recoveredPreparation: true, checkedAt: Date.now() };
            continue;
          }
          const witnessed = await messageToTab(state.tabId, {
            type: "bridge-reconcile", taskId, text: task.text,
            knownIds: state.knownIds, knownNativeIds: state.knownNativeIds,
            baselineTurnKey: state.baselineTurnKey,
            expectedTurnKey: state.expectedTurnKey,
            nativeBaselineAvailable: state.nativeBaselineAvailable,
          });
          if (!witnessed?.submitted) {
            health[taskId] = { recovering: false, ambiguous: true, checkedAt: Date.now() };
            continue;
          }
          const recovered = { ...state, ...witnessed, phase: "submitted", revision: 0 };
          const saved = (await chrome.storage.local.get("taskStates")).taskStates || {};
          saved[taskId] = recovered;
          await chrome.storage.local.set({ taskStates: saved });
          await control("/v1/receipt", { inputId: taskId, owner: state.owner,
            messageId: recovered.messageId, conversationId: recovered.conversationId,
            url: recovered.url });
          active.set(taskId, recovered);
          await messageToTab(state.tabId, { type: "bridge-watch", taskId,
            knownIds: recovered.knownIds, knownNativeIds: recovered.knownNativeIds,
            baselineTurnKey: recovered.baselineTurnKey,
            expectedTurnKey: recovered.expectedTurnKey,
            nativeBaselineAvailable: recovered.nativeBaselineAvailable,
            revision: recovered.revision }, 1);
          health[taskId] = { recovered: true, checkedAt: Date.now() };
        } catch (error) {
          health[taskId] = { recovering: false, error: error.message, checkedAt: Date.now() };
        }
        continue;
      }
      if (state.phase !== "submitted") continue;
      try {
        // Storage is written before /receipt. If its HTTP ACK was lost during
        // MV3 suspension, the journal can still be claimed while Chrome knows
        // the prompt was submitted. Restore that idempotent handoff BEFORE
        // the watcher publishes evidence; never replay bridge-send.
        await control("/v1/receipt", { inputId: taskId, owner: state.owner,
          messageId: state.messageId, conversationId: state.conversationId, url: state.url });
        active.set(taskId, state);
        const result = await messageToTab(state.tabId,
          { type: "bridge-watch", taskId, knownIds: state.knownIds,
            knownNativeIds: state.knownNativeIds,
            baselineTurnKey: state.baselineTurnKey,
            expectedTurnKey: state.expectedTurnKey,
            nativeBaselineAvailable: state.nativeBaselineAvailable,
            revision: state.revision }, 1);
        health[taskId] = { ...result, checkedAt: Date.now() };
      } catch (error) {
        health[taskId] = { watching: false, error: error.message, checkedAt: Date.now() };
      }
    }
    if (Object.keys(health).length) await chrome.storage.local.set({ bridgeDiagnostics: health });
  } finally { recovering = false; }
}

async function poll() {
  if (running) return;
  running = true;
  try {
    const result = await control("/v1/next");
    if (result.task) await dispatch(result.task);
  } catch { /* Health is shown in options; absent pairing is expected. */ }
  finally {
    running = false;
    if (Date.now() - lastRecoveryAt >= ACTIVE_RECOVERY_INTERVAL_MS) {
      lastRecoveryAt = Date.now();
      void recoverSubmitted().catch(() => {});
    }
  }
}

async function snapshot(message, sender) {
  if (!sender.tab || !Number.isInteger(sender.tab.id)) throw Error("No originating ChatGPT tab");
  const { taskStates = {} } = await chrome.storage.local.get("taskStates");
  const state = active.get(message.taskId) || taskStates[message.taskId];
  if (!state || state.tabId !== sender.tab.id ||
      !["submitted", "completed"].includes(state.phase))
    throw Error("No authorized turn for this browser tab");
  const receivedRoute = chatRoute(sender.tab.url);
  if (state.conversationId && receivedRoute &&
      receivedRoute !== state.conversationId.toLowerCase())
    throw Error("Browser tab changed ChatGPT conversation during an active Harness turn");
  if (typeof message.text !== "string" || message.text.length > 9_000_000)
    throw Error("Invalid assistant snapshot");
  // A lost Chrome runtime reply can replay an already committed revision.
  // Never fabricate an ACK without its SHA-256: ask the durable Control journal
  // to verify the same message ID and contents, including an existing final.
  const result = await control("/v1/snapshot", { inputId: message.taskId, text: message.text,
    messageId: message.messageId, settled: message.settled === true,
    sha256: message.sha256, revision: message.revision,
    final: message.final === true, url: sender.tab.url });
  state.revision = Math.max(state.revision, message.revision);
  state.url = sender.tab.url;
  if (message.final || state.phase === "completed") {
    state.phase = "completed";
    active.delete(message.taskId);
  } else active.set(message.taskId, state);
  const next = (await chrome.storage.local.get("taskStates")).taskStates || {};
  next[message.taskId] = state;
  await chrome.storage.local.set({ taskStates: next });
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "bridge-check") {
    void control("/v1/send-protocol").then(async version => {
      if (version.sendProtocol !== 2) throw Error("Native Send protocol mismatch");
      return control("/v1/health");
    }).then(result => sendResponse(result),
      error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "bridge-diagnostics") {
    void chrome.storage.local.get("bridgeDiagnostics").then(value =>
      sendResponse({ ok: true, tasks: value.bridgeDiagnostics ?? {} }),
    error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (!sender.tab?.url?.startsWith("https://chatgpt.com/")) return false;
  if (message.type === "bridge-pulse") { void poll(); return false; }
  if (message.type === "bridge-stage") {
    void inOrder(message.taskId, async () => {
      const { taskStates = {} } = await chrome.storage.local.get("taskStates");
      const state = taskStates[message.taskId];
      if (!state || state.phase !== "preparing" || state.tabId !== sender.tab.id ||
          (state.documentId && state.documentId !== sender.documentId))
        throw Error("Browser Send preparation belongs to another document");
      if (!Array.isArray(message.knownNativeIds) || !Array.isArray(message.knownIds))
        throw Error("Missing browser Send baseline");
      if (message.url !== sender.tab.url || !message.url.startsWith("https://chatgpt.com/"))
        throw Error("Browser Send staging URL changed before ownership checkpoint");
      taskStates[message.taskId] = { ...state, documentId: sender.documentId ?? null,
        stagedUrl: message.url,
        knownIds: message.knownIds, knownNativeIds: message.knownNativeIds,
        baselineTurnKey: message.baselineTurnKey ?? null,
        nativeBaselineAvailable: message.nativeBaselineAvailable === true };
      await chrome.storage.local.set({ taskStates });
      return { staged: true };
    }).then(sendResponse, error => sendResponse({ staged: false, error: error.message }));
    return true;
  }
  if (message.type === "bridge-authorize") {
    void inOrder(message.taskId, async () => {
      const { taskStates = {} } = await chrome.storage.local.get("taskStates");
      const state = taskStates[message.taskId];
      if (!state || state.tabId !== sender.tab.id || state.phase !== "preparing" ||
          state.documentId !== (sender.documentId ?? null) ||
          message.url !== state.stagedUrl || sender.tab.url !== state.stagedUrl ||
          typeof state.owner !== "string")
        throw Error("Stale browser document or Send already dispatched");
      // Persist the irreversible boundary before asking the backend. A lost
      // HTTP reply may leave this task ambiguous, NEVER safe to click again.
      taskStates[message.taskId] = { ...state, phase: "dispatching" };
      await chrome.storage.local.set({ taskStates });
      const result = await control("/v1/authorize",
        { inputId: message.taskId, owner: state.owner });
      return { authorized: result.authorized === true };
    }).then(sendResponse, error => sendResponse({ authorized: false, error: error.message }));
    return true;
  }
  if (message.type === "bridge-tool-pending" || message.type === "bridge-tool-ack") {
    void inOrder(message.taskId, async () => {
      const { taskStates = {} } = await chrome.storage.local.get("taskStates");
      const state = active.get(message.taskId) || taskStates[message.taskId];
      const mayReplayFinal = message.type === "bridge-tool-pending" && state?.phase === "completed";
      if (!state || state.tabId !== sender.tab.id || (state.phase !== "submitted" && !mayReplayFinal))
        throw Error("No authorized tool chronology for this ChatGPT tab");
      return control(message.type === "bridge-tool-pending" ? "/v1/tool/pending" : "/v1/tool/ack",
        { inputId: message.taskId, ...(message.type === "bridge-tool-ack" ? { id: message.id } : {}) });
    }).then(sendResponse, error => sendResponse({ error: error.message }));
    return true;
  }
  if (message.type === "bridge-snapshot") {
    void inOrder(message.taskId, () => snapshot(message, sender)).then(sendResponse,
      error => sendResponse({ error: error.message }));
    return true;
  }
  if (message.type === "bridge-error") {
    void inOrder(message.taskId, async () => {
      await control("/v1/fail", { inputId: message.taskId, message: message.error });
      active.delete(message.taskId);
    }).then(() => sendResponse({ ok: true }), e => sendResponse({ error: e.message }));
    return true;
  }
  return false;
});

chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if ((info.status !== "complete" && !info.url) ||
      !tab.url?.startsWith("https://chatgpt.com/")) return;
  void recoverSubmitted({ tabId: id }).catch(() => {});
});

chrome.alarms.create("bridge-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === "bridge-poll") void poll(); });
// A suspended MV3 worker can restart without a tab navigation. Reattach the
// DOM observer for any already submitted, unfinished input; never resend it.
void recoverSubmitted().catch(() => {});
void poll();
