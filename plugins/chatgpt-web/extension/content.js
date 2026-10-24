/* Unprivileged ChatGPT page adapter. DOM observation only: never intercepts
 * ChatGPT cookies, internal fetch, account tokens or protected private APIs. */
(() => {
  // Reloading an unpacked extension can execute a successor in the same tab
  // while the old isolated-world timers still exist. Retire the predecessor,
  // rather than suppressing the only content script with a stale boolean flag.
  try { globalThis.__homegrowhWebBridge?.stop?.(); }
  catch { /* the predecessor may already be invalidated */ }
  const dom = globalThis.HH_CHATGPT_DOM;
  if (!dom) throw new Error("Homegrowh DOM adapter did not load");
  const tasks = new Map();
  const nativeWaiters = new Set();
  // Local identity, not message guessing: a rejected Chrome sendMessage is a
  // transport failure. A delivered reply containing a durable error is not.
  const channelFailures = new WeakSet();
  let disposed = false;
  let pulseTimer = null;

  function contextInvalidated(error) {
    return /extension context invalidated|context invalidated/i.test(String(error?.message ?? error));
  }
  function transientControlFailure(error) {
    return channelFailures.has(error) ||
      /Homegrowh Control API temporarily unreachable:/.test(String(error?.message ?? error));
  }

  function finishWatch(task) {
    task.finished = true;
    task.observer?.disconnect();
    if (task.interval !== undefined) clearInterval(task.interval);
    tasks.delete(task.id);
  }

  // Chrome does not automatically clear old content-script timers when an
  // unpacked extension is reloaded. The old isolated world may still run, but
  // it must not keep messaging a revoked extension context.
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (pulseTimer !== null) clearInterval(pulseTimer);
    for (const task of [...tasks.values()]) finishWatch(task);
    // No wall-clock expiry: explicit extension disposal terminates all
    // outstanding MAIN-world reads without leaking message listeners.
    for (const cancel of [...nativeWaiters]) cancel();
  }
  globalThis.__homegrowhWebBridge = { stop: dispose };

  async function sendToBackground(message) {
    if (disposed) throw Error("Extension context invalidated");
    try {
      if (!chrome.runtime?.id) throw Error("Extension context invalidated");
      const reply = await chrome.runtime.sendMessage(message);
      // Pulses intentionally have no reply. Every evidence/ACK operation does:
      // undefined is a closed channel, not a negative business result.
      if (reply === undefined && message.type !== 'bridge-pulse')
        throw Error('Chrome message channel returned no acknowledgement');
      return reply;
    } catch (error) {
      if (contextInvalidated(error)) dispose();
      else if (error !== null && (typeof error === 'object' || typeof error === 'function'))
        channelFailures.add(error); // retain the original Chrome error
      throw error;
    }
  }

  const assistants = excluded => dom.assistants(excluded);
  const ids = () => dom.assistantIds();
  const hasStop = () => dom.hasStop();
  const composer = () => dom.composer();
  const NATIVE_REQUEST = 'homegrowh-native-terminal-request-v1';
  const NATIVE_RESULT = 'homegrowh-native-terminal-result-v1';
  const PUBLIC_REQUEST = 'homegrowh-native-public-messages-request-v1';
  const PUBLIC_RESULT = 'homegrowh-native-public-messages-result-v1';
  // The MAIN-world React observer is advisory for dispatch. CoS's own
  // page-owned Send receipt remains authoritative. An unavailable reader may
  // disable read-only recovery, but must never prevent a first legitimate Send.
  const PUBLIC_PROBE_TIMEOUT_MS = 4000;

  async function nativePublicMessages() {
    if (typeof window === 'undefined' || typeof window.postMessage !== 'function' ||
        typeof crypto.randomUUID !== 'function') return { available: false, messages: [] };
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      let settled = false;
      let timeout;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        nativeWaiters.delete(cancel);
        window.removeEventListener('message', received);
        resolve(value);
      };
      const cancel = () => finish({ available: false, messages: [] });
      const received = event => {
        if (event.source !== window || event.origin !== location.origin ||
            event.data?.type !== PUBLIC_RESULT || event.data.requestId !== requestId) return;
        const messages = event.data.messages;
        if (event.data.available !== true || !Array.isArray(messages) ||
            messages.length > 128 || messages.some(item => typeof item?.id !== 'string' ||
              typeof item.text !== 'string' || typeof item.completed !== 'boolean') ||
            !Number.isSafeInteger(event.data.toolCount ?? 0) || (event.data.toolCount ?? 0) < 0) {
          finish({ available: false, messages: [] }); return;
        }
        finish({ available: true, messages, toolCount: event.data.toolCount ?? 0,
          dynamicExec: event.data.dynamicExec === true,
          turnKey: typeof event.data.turnKey === 'string' &&
            event.data.turnKey.length <= 256 ? event.data.turnKey : null });
      };
      // No response is NOT a claimed successful ledger read. Save an explicit
      // unavailable baseline and let CoS determine actual Send acceptance.
      // In particular, never wait indefinitely before calling insertPrompt.
      nativeWaiters.add(cancel);
      timeout = setTimeout(cancel, PUBLIC_PROBE_TIMEOUT_MS);
      window.addEventListener('message', received);
      try { window.postMessage({ type: PUBLIC_REQUEST, requestId }, location.origin); }
      catch { finish({ available: false, messages: [] }); }
    });
  }

  async function nativeMessageStatus(observedId) {
    // No DOM-only heuristic can distinguish a completed final answer from
    // "I'll read the file..." commentary before a native MCP tool call.
    // The MAIN-world reader checks the current turn model's explicit final.
    if (typeof window === 'undefined' || typeof window.postMessage !== 'function' ||
        typeof crypto.randomUUID !== 'function') return { completed: false, terminal: false };
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      let settled = false;
      let timeout;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        nativeWaiters.delete(cancel);
        window.removeEventListener('message', received);
        resolve(value);
      };
      const cancel = () => finish({ completed: false, terminal: false });
      const received = event => {
        if (event.source !== window || event.origin !== location.origin ||
            event.data?.type !== NATIVE_RESULT || event.data.requestId !== requestId) return;
        finish({ completed: event.data.available === true && event.data.completed === true,
          terminal: event.data.available === true && event.data.terminal === true });
      };
      nativeWaiters.add(cancel);
      timeout = setTimeout(cancel, PUBLIC_PROBE_TIMEOUT_MS);
      window.addEventListener('message', received);
      try { window.postMessage({ type: NATIVE_REQUEST, requestId, observedId }, location.origin); }
      catch { finish({ completed: false, terminal: false }); }
    });
  }
  function diagnostics(taskId) {
    const task = tasks.get(taskId);
    const nodes = assistants(task?.known);
    return { watching: !!task && !task.finished, url: location.href,
      assistantNodes: nodes.length, assistantTexts: nodes.filter(item => item.text.trim()).length,
      composerReady: !!composer(), stopVisible: hasStop(),
      observedMessages: task?.observed.size ?? 0,
      lastObservedChars: task?.lastObservedText?.length ?? 0,
      lastSentChars: task?.lastSent?.length ?? 0,
      revision: task?.revision ?? 0 };
  }
  async function emit(task, message, final = false) {
    // Each browser completion contributes one immutable segment. The Control
    // API performs idempotent append by message ID, so recovering an observer
    // does not lose or replay previously accepted segments.
    const bytes = new TextEncoder().encode(message.text);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
    task.revision++;
    const reply = await sendToBackground({ type: "bridge-snapshot", taskId: task.id,
      revision: task.revision, messageId: message.id, text: message.text,
      settled: true, sha256, final });
    if (reply?.error) throw Error(reply.error);
    if (reply?.sha256 !== sha256) throw Error("Homegrowh Control API returned mismatched text digest");
    task.committed.set(message.id, message.text);
    task.lastSent = [...task.committed.values()].join("\n\n");
    if (final) finishWatch(task);
  }
  function watch(id, knownIds, startingRevision = 0, knownNativeIds = [],
    nativeBaselineAvailable = false, baselineTurnKey = null, expectedTurnKey = null) {
    if (disposed) return { watching: false, error: "Extension context invalidated" };
    const previous = tasks.get(id);
    if (previous) return diagnostics(id);
    const task = { id, known: new Set(knownIds ?? []),
      nativeKnown: new Set(knownNativeIds ?? []), observed: new Map(),
      // If pre-send React evidence was absent on an existing conversation,
      // native rows seen later may still belong to the PRIOR completed turn.
      // Never allow that stale final to terminate this new request.
      trustNativeLedger: nativeBaselineAvailable === true ||
        (knownIds?.length ?? 0) === 0,
      baselineTurnKey,
      expectedTurnKey,
      lastChangedAt: new Map(), committed: new Map(),
      revision: startingRevision, lastSent: "", lastChange: Date.now(), lastObservedText: "",
      startedAt: Date.now(),
      sawStop: false, finished: false, busy: false, pending: false };
    tasks.set(id, task);
    // DOM mutations from unrelated components must not reset the completion
    // clock. Only actual assistant text changes may move lastChange forward.
    const observer = new MutationObserver(() => { task.pending = true; });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    task.observer = observer;
    task.interval = setInterval(async () => {
      if (disposed || task.finished) { finishWatch(task); return; }
      if (task.busy) return;
      task.busy = true;
      try {
        // Prefer ChatGPT's typed public message ledger, as CoS does. It
        // contains exact authored Markdown, stable order, and an explicit
        // end_turn proof. DOM text is only a fallback for older page shapes.
        const barrier = await sendToBackground({ type: 'bridge-tool-pending', taskId: id });
        if (barrier?.error) throw Error(barrier.error);
        const nativeLedger = task.trustNativeLedger
          ? await nativePublicMessages() : { available: false, messages: [] };
        if (nativeLedger.available) {
          // A new ID alone does not establish new-turn ownership: late NSIS
          // messages from the previous assistant turn can appear after Send.
          // CoS's accepted USER receipt carries the exact page turn identity.
          // Never journal another turn's messages as this Harness response.
          if (task.expectedTurnKey
            ? nativeLedger.turnKey !== task.expectedTurnKey
            : task.baselineTurnKey && nativeLedger.turnKey === task.baselineTurnKey) return;
          const current = nativeLedger.messages.filter(item => !task.nativeKnown.has(item.id));
          task.lastObservedText = current.map(item => item.text).join('\n\n');
          for (const message of current) {
            if (task.committed.has(message.id)) {
              if (task.committed.get(message.id) !== message.text)
                throw Error('ChatGPT changed a previously completed public message');
              continue;
            }
            // No quiet-timer guess: only the model's own completed flag makes
            // a public message immutable. An in-progress message blocks later
            // messages to preserve the original authored ordering.
            if (!message.completed) break;
            await emit(task, message, message.terminal === true);
            if (task.finished) break;
          }
          if (barrier?.id && !task.finished &&
              (!task.baselineTurnKey || nativeLedger.turnKey !== task.baselineTurnKey) &&
              (nativeLedger.toolCount >= barrier.toolIndex ||
                (nativeLedger.dynamicExec && nativeLedger.toolCount > 0))) {
            // ACK comes after all immutable pre-tool messages were durably
            // committed. The provider replays them in SSE before function_call.
            const ack = await sendToBackground({ type: 'bridge-tool-ack',
              taskId: id, id: barrier.id });
            if (ack?.error || ack?.accepted !== true)
              throw Error(ack?.error ?? 'Tool ordering receipt was not accepted');
          }
          return;
        }
        // With a confirmed page turn, an unavailable model ledger must not
        // silently fall back to scanning arbitrary old assistant DOM nodes.
        if (task.expectedTurnKey) return;
        task.sawStop ||= hasStop();
        const now = Date.now();
        const visible = assistants(task.known).filter(item => item.text.trim());
        for (const item of visible) {
          if (task.observed.get(item.id) !== item.text) {
            task.lastChangedAt.set(item.id, now);
            task.observed.set(item.id, item.text);
          }
        }
        const combined = [...task.observed.values()].join("\n\n");
        if (combined !== task.lastObservedText) {
          task.lastObservedText = combined;
          task.lastChange = now;
          task.pending = true;
        }
        // Every message has its OWN stabilization clock: a later final that
        // is still streaming must not hold back an already completed earlier
        // commentary message.
        for (const message of visible) {
          if (task.committed.has(message.id)) continue;
          if (now - (task.lastChangedAt.get(message.id) ?? now) < 350) break;
          const native = await nativeMessageStatus(message.id);
          if (!native.completed) break; // preserve assistant message order
          const fresh = assistants(task.known).find(item => item.id === message.id);
          if (!fresh || fresh.text !== message.text) { task.pending = true; break; }
          await emit(task, message, native.terminal);
          if (native.terminal || task.finished) break;
        }
        // An unknown ChatGPT page state must not be marked successful.
      } catch (error) {
        if (disposed || contextInvalidated(error)) { dispose(); return; }
        if (transientControlFailure(error)) {
          // No arbitrary deadline. A transient localhost transport outage
          // cannot turn an in-progress tool invocation into a failed ChatGPT
          // turn. The next watcher poll replays the SAME immutable evidence.
          task.pending = true;
          return;
        }
        finishWatch(task);
        await sendToBackground({ type: "bridge-error", taskId: id,
          error: error.message }).catch(() => {});
      } finally { task.busy = false; }
    }, 500);
    return diagnostics(id);
  }

  async function submit(text, taskId) {
    if (disposed) return { submitted: false, error: "Extension context invalidated" };
    // VENDORED DIRECTLY from Chat On Steroids (MIT):
    //   CLF_DOM.insertPrompt() and CLF_DOM.send().
    // Do not approximate React editor insertion, Send gating, button identity
    // or acceptance receipts here. CoS owns their lifecycle within its exact
    // DOM module. Harness still owns the authorized input ID and one-click
    // delivery/acknowledgement journal outside the page.
    const native = globalThis.CLF_DOM;
    if (typeof native?.composer !== "function" ||
        typeof native?.insertPrompt !== "function" ||
        typeof native?.send !== "function")
      return { submitted: false, error: "Chat On Steroids native composer module is not loaded" };
    let field = native.composer();
    while (!field) {
      if (disposed) return { submitted: false, error: "Extension context invalidated" };
      await new Promise(resolve => setTimeout(resolve, 250));
      field = native.composer();
    }
    if (!field) return { submitted: false,
      error: "ChatGPT native composer is unavailable; sign in or open a normal chat" };
    const knownIds = ids();
    // Capture the existing native messages BEFORE clicking Send. Filtering
    // this durable baseline prevents a reattached observer from mistaking a
    // finished response in the previous turn for the newly requested answer.
    const initialNative = await nativePublicMessages();
    const knownNativeIds = initialNative.available ? initialNative.messages.map(item => item.id) : [];
    let insertReason = "not accepted";
    if (!native.insertPrompt(text, false, reason => { insertReason = reason; }))
      return { submitted: false, error: `CoS insertPrompt refused: ${insertReason}` };
    const staged = await sendToBackground({ type: "bridge-stage", taskId, knownIds,
      knownNativeIds, baselineTurnKey: initialNative.turnKey ?? null,
      nativeBaselineAvailable: initialNative.available, url: location.href });
    if (staged?.staged !== true)
      return { submitted: false, error: staged?.error ?? "Native Send preparation was not recorded" };
    let sendReason = "not accepted";
    let acceptedMessageId = null;
    let acceptedTurnKey = null;
    let acceptedConversationId = null;
    const submitted = await native.send({
      acceptanceTimeoutMs: null,
      stillCurrent: () => !disposed && native.composer() === field,
      stillCurrentAfterClick: () => !disposed,
      // CoS requires a FRESH page-owned matching user message, rather than
      // mistaking a click, cleared composer or navigation for acceptance.
      acceptUserReceipt: (message, conversationId) => {
        if (!message || message.role !== "user" ||
            typeof message.id !== "string" || !message.id ||
            (conversationId !== null && typeof conversationId !== "string")) return false;
        acceptedMessageId = message.id;
        acceptedTurnKey = typeof message.turnId === "string" && message.turnId
          ? message.turnId : null;
        acceptedConversationId = conversationId;
        return true;
      },
      // Called by CoS only after the real Send control is ready and the exact
      // draft still belongs to this document. Backend commits the irreversible
      // dispatch checkpoint BEFORE Chrome is allowed to click.
      beforeSend: async stillCurrent => {
        if (!stillCurrent() || disposed) return false;
        const result = await sendToBackground({ type: "bridge-authorize", taskId,
          url: location.href });
        return result?.authorized === true && stillCurrent() && !disposed;
      },
      clearAcceptedDraft: true,
      explain: reason => { sendReason = reason; },
    });
    if (!submitted) return { submitted: false,
      error: `CoS native send was not accepted: ${sendReason}` };
    if (!acceptedMessageId) return { submitted: false,
      error: "ChatGPT Send has no attributable native user-message receipt" };
    return { submitted: true, messageId: acceptedMessageId,
      expectedTurnKey: acceptedTurnKey,
      conversationId: acceptedConversationId ?? native.conversationId?.() ?? null,
      knownIds, knownNativeIds,
      nativeBaselineAvailable: initialNative.available,
      baselineTurnKey: initialNative.turnKey ?? null, url: location.href };
  }

  // Recovery may inspect a page-owned user row after the pre-click baseline,
  // but must never insert into the composer or click Send.
  function reconcileSent(message) {
    const native = globalThis.CLF_DOM;
    // If the native baseline was unavailable before Send, a pre-existing
    // identical user row cannot prove that this Send clicked. Fail closed.
    if (message.nativeBaselineAvailable !== true ||
        !native || typeof native.messages !== "function") return { submitted: false };
    const prior = new Set(message.knownNativeIds ?? []);
    const normalize = value => String(value ?? "").replace(/\s+/g, "");
    const candidates = native.messages().filter(item =>
      item?.role === "user" && typeof item.id === "string" && item.id &&
      !prior.has(item.id) && normalize(item.text) === normalize(message.text));
    if (candidates.length !== 1) return { submitted: false, ambiguous: true };
    return { submitted: true, messageId: candidates[0].id,
      expectedTurnKey: candidates[0].turnId ?? null,
      conversationId: native.conversationId?.() ?? null, url: location.href,
      knownIds: message.knownIds ?? [], knownNativeIds: message.knownNativeIds ?? [],
      nativeBaselineAvailable: true,
      baselineTurnKey: message.baselineTurnKey ?? null };
  }

  function dispatchBridge(message) {
    if (message.type === "bridge-ready") {
      return { ready: !disposed };
    }
    if (message.type === "bridge-inspect") {
      return diagnostics(message.taskId);
    }
    if (message.type === "bridge-send") {
      return submit(message.text, message.taskId).catch(error =>
        ({ submitted: false, error: error.message }));
    }
    if (message.type === "bridge-reconcile") return reconcileSent(message);
    if (message.type === "bridge-watch") {
      return watch(message.taskId, message.knownIds, message.revision,
        message.knownNativeIds, message.nativeBaselineAvailable, message.baselineTurnKey,
        message.expectedTurnKey);
    }
    return { error: "Unsupported bridge operation" };
  }
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (!["bridge-ready", "bridge-inspect", "bridge-send", "bridge-watch"].includes(message.type))
      return false;
    const result = dispatchBridge(message);
    if (message.type === "bridge-send") {
      void result.then(reply, error => reply({ submitted: false, error: error.message }));
      return true;
    }
    reply(result);
    return false;
  });
  // The privileged extension worker invokes this adapter via
  // chrome.scripting.executeScript in the same ISOLATED world. This removes
  // ambiguity from simultaneous old/new runtime.onMessage listeners.
  globalThis.__homegrowhWebBridge = { version: 3, stop: dispose,
    dispatch: dispatchBridge };
  // Alarms provide a secondary dispatch path after a background worker
  // suspension. A revoked old content-script context self-disposes immediately.
  pulseTimer = setInterval(() => {
    void sendToBackground({ type: "bridge-pulse" }).catch(() => {});
  }, 5_000);
})();
