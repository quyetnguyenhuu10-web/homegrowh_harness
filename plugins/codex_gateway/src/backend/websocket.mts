import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { CODEX_COMPACTION_TEST_MODEL_ID, CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID } from "../models.shared_leaf.mts";
export { CODEX_COMPACTION_TEST_MODEL_ID, CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID,
  CODEX_MODEL_SELECTION, extensionModels } from "../models.shared_leaf.mts";


// The upstream Codex WebSocket uses Responses events, not the Realtime API.
// Its connection and continuation state are owned exclusively by this gateway.
const MAX_PAYLOAD = 128 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 7000;
const IDLE_PING_INTERVAL_MS = 25000;
// Rotate between requests before the upstream's absolute 60-minute limit.
const MAX_CONNECTION_AGE_MS = 30 * 60 * 1000;
const SOCKET_PROBE_TIMEOUT_MS = 5000;

export class WebSocketHandshakeError extends Error {
  constructor(cause) {
    super(`Codex WebSocket handshake failed: ${cause.message}`, { cause });
    this.name = "WebSocketHandshakeError";
  }
}

function withoutContinuationMetadata(request) {
  // Codex excludes these transport/turn metadata fields from the continuation
  // comparison, but still compares model, tools, reasoning, cache key, etc.
  const { input: _input, client_metadata: _metadata,
    stream_options: _streamOptions, access_programs: _accessPrograms, ...rest } = request;
  return rest;
}

function serverTurnState(event) {
  // Upstream Codex emits its routing headers in codex.response.metadata.
  // response.metadata is an ordinary response event with a different shape.
  if ((event.type !== "codex.response.metadata" && event.type !== "response.metadata")
      || !event.headers || typeof event.headers !== "object") return null;
  for (const [name, value] of Object.entries(event.headers)) {
    if (name.toLowerCase() !== "x-codex-turn-state") continue;
    const token = Array.isArray(value) ? value[0] : value;
    return typeof token === "string" && token.length ? token : null;
  }
  return null;
}

// A full request is always available from the existing model-protocol DSL.
// Only use a WS delta if *every* earlier item (including the native server
// output from the previous response) is an exact prefix of the new request.
// Never guess at a missing item or modify the original model history.
function sameResponseItem(previous, current) {
  if (isDeepStrictEqual(previous, current)) return true;
  if (!previous || !current || typeof previous !== "object" || typeof current !== "object")
    return false;
  // A late tool result can change the effective result, and must not be skipped.
  if (previous.type === "function_call_output" || current.type === "function_call_output")
    return false;
  const { internal_chat_message_metadata_passthrough: _a, ...earlier } = previous;
  const { internal_chat_message_metadata_passthrough: _b, ...now } = current;
  return isDeepStrictEqual(earlier, now);
}

export function incrementalInputDecision(previousRequest, previousResponse, currentRequest) {
  if (!previousRequest) return { suffix: null, reason: "no_previous_request" };
  if (!previousResponse?.id || !Array.isArray(previousResponse.output))
    return { suffix: null, reason: "no_previous_response" };
  if (!isDeepStrictEqual(withoutContinuationMetadata(previousRequest),
      withoutContinuationMetadata(currentRequest)))
    return { suffix: null, reason: "request_properties_changed" };
  const baseline = [...previousRequest.input, ...previousResponse.output];
  if (baseline.length > currentRequest.input.length)
    return { suffix: null, reason: "input_shortened" };
  for (let i = 0; i < baseline.length; i++) {
    if (!sameResponseItem(baseline[i], currentRequest.input[i]))
      return { suffix: null, reason: "input_mismatch" };
  }
  return { suffix: currentRequest.input.slice(baseline.length), reason: "incremental" };
}

export function incrementalInput(previousRequest, previousResponse, currentRequest) {
  return incrementalInputDecision(previousRequest, previousResponse, currentRequest).suffix;
}

function isOutputItem(item) {
  return item !== null && typeof item === "object" && !Array.isArray(item)
    && typeof item.type === "string";
}

function sameOutputIdentity(left, right) {
  if (left.type !== right.type) return false;
  if (left.id && right.id) return left.id === right.id;
  if (left.call_id && right.call_id) return left.call_id === right.call_id;
  return isDeepStrictEqual(left, right);
}

// Reconcile only the gateway's private baseline, never the SSE events or history.
// item.done owns native/opaque fields; completed.output may be a reduced snapshot.
// A sparse or conflicting position cannot safely support a delta: return null
// so the next request uses the caller's full input on the same healthy socket.
function completedOutputSnapshot(doneItems, terminal) {
  if (terminal.length > 4096) return null;
  const slots = new Map();
  for (const { index, item } of doneItems) {
    if (!isOutputItem(item) || (index !== undefined
        && (!Number.isSafeInteger(index) || index < 0 || index >= 4096))) return null;
    const existing = [...slots].find(([, earlier]) => sameOutputIdentity(earlier, item));
    if (existing) {
      if (index !== undefined && index !== existing[0]) return null;
      slots.set(existing[0], { ...existing[1], ...item });
      continue;
    }
    const position = index ?? slots.size;
    if (slots.has(position)) return null;
    slots.set(position, item);
  }
  const matched = new Set();
  for (let index = 0; index < terminal.length; index++) {
    const item = terminal[index];
    if (!isOutputItem(item)) return null;
    const existing = [...slots].find(([, earlier]) => sameOutputIdentity(earlier, item));
    if (existing) {
      if (matched.has(existing[0])) return null;
      matched.add(existing[0]);
      slots.set(existing[0], { ...item, ...existing[1] });
    } else {
      // Only fill an unoccupied terminal position. Never overwrite another
      // provider item's identity just because the terminal list was shortened.
      if (slots.has(index)) return null;
      matched.add(index);
      slots.set(index, item);
    }
  }
  const ordered = [...slots].sort(([left], [right]) => left - right);
  if (ordered.some(([position], index) => position !== index)) return null;
  return structuredClone(ordered.map(([, item]) => item));
}

function connect(url, headers, signal, WebSocketClass, onResponseHeaders) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketClass(url, {
      headers: { ...headers, Accept: "application/json" },
      handshakeTimeout: CONNECT_TIMEOUT_MS,
      perMessageDeflate: true,
      maxPayload: MAX_PAYLOAD,
    });
    let handshakeTurnState = null;
    const onUpgrade = response => {
      try { onResponseHeaders(response.headers); }
      catch (cause) { dispose(); terminateAttempt(); reject(cause); return; }
      const token = response.headers?.["x-codex-turn-state"];
      if (typeof token === "string" && token) handshakeTurnState = token;
    };
    const onUnexpectedResponse = (_request, response) => {
      try { onResponseHeaders(response.headers); }
      catch (cause) { response.resume(); dispose(); terminateAttempt(); reject(cause); return; }
      response.resume();
      failed(new Error(`Codex WebSocket upgrade returned HTTP ${response.statusCode}`));
    };
    const dispose = () => {
      socket.off("upgrade", onUpgrade);
      socket.off("unexpected-response", onUnexpectedResponse);
      socket.off("open", opened);
      socket.off("error", failed);
      socket.off("close", closed);
      signal.removeEventListener("abort", canceled);
    };
    const opened = () => { dispose(); resolve({ socket, turnState: handshakeTurnState }); };
    const terminateAttempt = () => {
      // ws emits an asynchronous error when terminating during CONNECTING.
      // The original handshake/cancel error still belongs to this Promise.
      socket.once("error", () => {});
      socket.terminate();
    };
    const failed = error => { dispose(); terminateAttempt(); reject(new WebSocketHandshakeError(error)); };
    const closed = () => failed(new Error("Connection closed before upgrade completed"));
    const canceled = () => { dispose(); terminateAttempt(); reject(signal.reason ?? new Error("Request canceled")); };
    socket.on("upgrade", onUpgrade);
    socket.on("unexpected-response", onUnexpectedResponse);
    socket.once("open", opened);
    socket.once("error", failed);
    socket.once("close", closed);
    signal.addEventListener("abort", canceled, { once: true });
    if (signal.aborted) canceled();
  });
}

// OPEN alone does not guarantee that an idle TCP connection still has a peer.
// Probe a reused socket before sending any model request; no generation has
// started, so a failed probe may safely retire only this physical connection.
function probeSocket(socket, signal, WebSocketClass, timeoutMs) {
  if (socket.readyState !== WebSocketClass.OPEN) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    let timer;
    const nonce = randomBytes(12);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("pong", onPong);
      socket.off("close", onClose);
      socket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const complete = alive => { cleanup(); resolve(alive); };
    // A delayed pong from an earlier idle ping cannot validate this request.
    const onPong = data => {
      if (Buffer.isBuffer(data) && data.equals(nonce))
        complete(socket.readyState === WebSocketClass.OPEN);
    };
    const onClose = () => complete(false);
    const onError = () => complete(false);
    const onAbort = () => { cleanup(); reject(signal.reason ?? new Error("Request canceled")); };
    socket.on("pong", onPong);
    socket.once("close", onClose);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    timer = setTimeout(() => complete(false), timeoutMs);
    timer.unref?.();
    try { socket.ping(nonce); }
    catch { complete(false); }
  });
}

export function createCodexWebSocketTransport({
  endpoint, WebSocketClass = WebSocket, onDiagnostic = null,
  cacheState = null,
  idlePingIntervalMs = IDLE_PING_INTERVAL_MS,
  maxConnectionAgeMs = MAX_CONNECTION_AGE_MS,
  socketProbeTimeoutMs = SOCKET_PROBE_TIMEOUT_MS,
  turnRouting = createCodexTurnRouting({ cacheState }),
} = {}) {
  if (!Number.isSafeInteger(idlePingIntervalMs) || idlePingIntervalMs <= 0)
    throw new TypeError("idlePingIntervalMs must be a positive integer");
  if (!Number.isSafeInteger(maxConnectionAgeMs) || maxConnectionAgeMs <= 0)
    throw new TypeError("maxConnectionAgeMs must be a positive integer");
  if (!Number.isSafeInteger(socketProbeTimeoutMs) || socketProbeTimeoutMs <= 0)
    throw new TypeError("socketProbeTimeoutMs must be a positive integer");
  const sessions = new Map();
  let stopped = false;

  // Codex's ModelClient owns the conversation across turn-scoped sessions.
  // A closed idle WebSocket invalidates *socket-local continuation*, not the
  // conversation's last request/response held by the gateway process.
  function retireConnection(sessionId, state, reason) {
    const socket = state.socket;
    if (state.idlePingTimer) clearInterval(state.idlePingTimer);
    state.idlePingTimer = null;
    state.socket = null;
    state.openedAt = null;
    state.canContinue = false;
    // Like Codex ModelClientSession, routing belongs to the logical user turn,
    // not this physical socket. Only a new turn/auth owner clears the token.
    onDiagnostic?.({ event: "connection_retired", conversationId: sessionId, reason });
    if (socket && socket.readyState !== WebSocketClass.CLOSED) socket.terminate();
  }

  async function stream({ sessionId, owner, headers, payload, signal, emit, turn = visibleTurn(payload) }) {
    if (stopped) throw new Error("Codex WebSocket transport is stopped");
    const fullInput = structuredClone(payload);
    let state = sessions.get(sessionId);
    if (state?.busy) {
      const error = new Error("This Codex conversation already has an active WebSocket request");
      error.status = 409;
      throw error;
    }
    if (state && state.owner !== owner) {
      // Codex explicitly resets provider connection state on auth-owner change.
      retireConnection(sessionId, state, "owner_changed");
      state = null;
    }
    if (!state) {
      state = { socket: null, openedAt: null, idlePingTimer: null, owner, turnState: null,
        busy: false, request: null, response: null, canContinue: false };
      sessions.set(sessionId, state);
    }
    const routing = turnRouting.begin(owner, sessionId, turn);
    state.turnState = routing.token();
    // Reserve before the asynchronous handshake so concurrent Sends cannot
    // create two sockets for the same conversation.
    state.busy = true;
    if (state.socket && state.socket.readyState !== WebSocketClass.OPEN) {
      retireConnection(sessionId, state, "socket_not_open");
    }
    if (state.socket && (state.openedAt === null
        || Date.now() - state.openedAt >= maxConnectionAgeMs)) {
      // Ping cannot renew a socket's absolute lifetime. Do not touch a
      // generation already in flight; this runs before the next request.
      retireConnection(sessionId, state, "connection_age_limit");
    }
    if (state.socket) {
      let alive;
      try { alive = await probeSocket(state.socket, signal, WebSocketClass, socketProbeTimeoutMs); }
      catch (error) { state.busy = false; throw error; }
      if (stopped) { state.busy = false; throw new Error("Codex WebSocket transport is stopped"); }
      if (!alive) retireConnection(sessionId, state, "socket_probe_failed");
    }
    if (!state.socket) {
      try {
        // Match Codex's Responses WebSocket v2 handshake. The stable thread ID
        // is the existing authenticated conversation ID, not a Session V2 ID.

        const turnRoutingReused = state.turnState !== null;
        const connection = await connect(endpoint, {
          ...headers,

          ...(state.turnState ? { "x-codex-turn-state": state.turnState } : {}),
          "OpenAI-Beta": "responses_websockets=2026-02-06",
          "thread-id": sessionId,
          "x-client-request-id": sessionId,
        }, signal, WebSocketClass, responseHeaders => {

          const token = responseHeaders?.["x-codex-turn-state"];
          if (!state.turnState && typeof token === "string" && token) {
            routing.capture(token);
            state.turnState = routing.token();
          }
        });
        state.socket = connection.socket;
        state.openedAt = Date.now();
        onDiagnostic?.({ event: "connection_opened", conversationId: sessionId,
          turnRoutingReused });
      }
      catch (error) {
        retireConnection(sessionId, state, "handshake_failed");
        state.busy = false;
        throw error;
      }
      // Keep an error owner while the socket is idle between requests. An
      // unhandled 'error' event on a reusable ws socket would crash Node.
      const connectedSocket = state.socket;
      // Keep connection-local continuation alive during user/tool idle time.
      // WebSocket control-frame ping does not add model input or mutate history.
      // A gateway process restart still loses this socket by design.
      state.idlePingTimer = setInterval(() => {
        if (state.busy || state.socket !== connectedSocket
            || connectedSocket.readyState !== WebSocketClass.OPEN) return;
        try { connectedSocket.ping(); }
        catch {
          retireConnection(sessionId, state, "idle_ping_failed");
        }
      }, idlePingIntervalMs);
      state.idlePingTimer.unref?.();
      connectedSocket.on("error", () => {
        if (!state.busy && state.socket === connectedSocket)
          retireConnection(sessionId, state, "idle_socket_error");
      });
      connectedSocket.on("close", code => {
        onDiagnostic?.({ event: "connection_closed", conversationId: sessionId, code });
        if (!state.busy && state.socket === connectedSocket)
          retireConnection(sessionId, state, "idle_socket_closed");
      });
    }
    const socket = state.socket;
    const makeEvent = ({ previousResponseId = null, input = fullInput.input,
      generate } = {}) => ({
      type: "response.create", ...fullInput,
      previous_response_id: previousResponseId,
      input,
      ...(generate === false ? { generate: false } : {}),
      ...(state.turnState ? { client_metadata: {
        ...(fullInput.client_metadata ?? {}), "x-codex-turn-state": state.turnState,
      } } : {}),
    });
    const queue = [];
    let notify = null;
    const enqueue = value => {
      if (notify) { const resolve = notify; notify = null; resolve(value); }
      else queue.push(value);
    };
    const next = () => queue.length ? Promise.resolve(queue.shift())
      : new Promise(resolve => { notify = resolve; });
    const onMessage = data => {
      try { enqueue({ event: JSON.parse(data.toString("utf8")) }); }
      catch (error) { enqueue({ error: new Error(`Invalid upstream Codex WebSocket JSON: ${error.message}`, { cause: error }) }); }
    };
    const onError = error => enqueue({ error });
    const onClose = (code, reason) => enqueue({ error: Object.assign(new Error(
      `Codex WebSocket closed during response (${code}): ${reason.toString()}`),
      { close_code: code, close_reason: reason.toString() }) });
    const onAbort = () => enqueue({ error: signal.reason ?? new Error("Request canceled") });
    socket.on("message", onMessage);
    socket.on("error", onError);
    socket.on("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    let keep = false;
    let connectionLimitReached = false;
    try {
      // Codex v2 uses a response.create(generate=false) prewarm before the
      // first generation on a fresh socket. This sends the full DSL history
      // to establish its server-side prefix without generating an answer.
      // The real request then continues from that response ID with an empty
      // delta. This also works after the Gateway process has restarted.
      if (!state.canContinue) {
        onDiagnostic?.({ event: "prewarm_started", conversationId: sessionId,
          reason: state.request ? "connection_closed" : "no_previous_request" });
        socket.send(serializeCodexWire(makeEvent({ generate: false })));
        for (;;) {
          const item = await next();
          if (item.error) throw item.error;
          const event = item.event;
          if (!event || typeof event.type !== "string")
            throw new Error("Invalid Codex WebSocket prewarm event");
          if (turn && !state.turnState) {
            routing.capture(serverTurnState(event));
            state.turnState = routing.token();
          }
          if (event.type === "response.failed" || event.type === "response.incomplete"
              || event.type === "error") {
            throw new Error("Codex WebSocket prewarm was rejected: "
              + (event.error?.message ?? event.type));
          }
          if (event.type === "response.output_item.done")
            throw new Error("Codex WebSocket prewarm unexpectedly generated output");
          if (event.type !== "response.completed") continue;
          const response = event.response;
          if (!response || typeof response.id !== "string" || !response.id
              || (response.status !== undefined && response.status !== "completed")
              || !Array.isArray(response.output) || response.output.length !== 0)
            throw new Error("Codex WebSocket prewarm returned an invalid response snapshot");
          state.request = fullInput;
          state.response = { id: response.id, output: [] };
          state.canContinue = true;
          const inputTokens = response.usage?.input_tokens;
          const cachedTokens = response.usage?.input_tokens_details?.cached_tokens;
          if (Number.isSafeInteger(inputTokens) && inputTokens >= 0
              && Number.isSafeInteger(cachedTokens) && cachedTokens >= 0) {
            // The warmup may have its own input/cache cost. Account for it
            // separately instead of making generation's hit rate misleading.
            onDiagnostic?.({ event: "prewarm_cache_usage", conversationId: sessionId,
              inputTokens, cachedTokens });
          }
          onDiagnostic?.({ event: "prewarm_completed", conversationId: sessionId });
          break;
        }
      }
      const decision = incrementalInputDecision(state.request, state.response, fullInput);
      const suffix = decision.suffix;
      onDiagnostic?.({ event: "continuation", conversationId: sessionId,
        connectionReused: state.canContinue,
        mode: suffix === null ? "full" : "incremental", reason: decision.reason });
      socket.send(serializeCodexWire(makeEvent({
        previousResponseId: suffix === null ? null : state.response.id,
        input: suffix === null ? fullInput.input : suffix,
      })));
      let retriedMissingPrevious = false;
      let started = false;
      const doneItems = [];
      let outputSnapshotAvailable = true;
      for (;;) {
        const item = await next();
        if (item.error) throw item.error;
        const event = item.event;
        if (!event || typeof event.type !== "string") throw new Error("Invalid Codex WebSocket response event");
        const missingPrevious = event.type === "error"
          && (event.error?.code === "previous_response_not_found"
            || event.error?.type === "previous_response_not_found");
        if (missingPrevious && !started && suffix !== null && !retriedMissingPrevious) {
          // The connection lost its in-memory predecessor. It rejected the
          // continuation, so sending a *full* request is safe in this case.
          retriedMissingPrevious = true;
          state.canContinue = false;
          // A missing socket-local predecessor does not invalidate same-turn routing.
          doneItems.length = 0;
          socket.send(serializeCodexWire(makeEvent()));
          continue;
        }
        if (turn && !state.turnState) {
          routing.capture(serverTurnState(event));
          state.turnState = routing.token();
        }
        if (event.type === "response.created" || event.type === "response.output_item.done") started = true;
        if (event.type === "response.output_item.done") {
          if (doneItems.length >= 4096) outputSnapshotAvailable = false;
          else doneItems.push({ index: event.output_index, item: structuredClone(event.item) });
        }
        if (event.type === "response.completed") {
          const response = event.response;
          if (!response || typeof response.id !== "string" || !response.id
              || !Array.isArray(response.output)
              || (response.status !== undefined && response.status !== "completed")) {
            await emit(event); // Preserve upstream evidence even for an invalid terminal snapshot.
            throw new Error("Codex WebSocket completed without a valid output snapshot");
          }
          const output = outputSnapshotAvailable
            ? completedOutputSnapshot(doneItems, response.output) : null;
          // Durable evidence survives process death, but response IDs are NOT
          // reused on a different socket. The caller remains the history owner.
          cacheState?.save(owner, sessionId, { completed: { request: fullInput,
            response: { id: response.id, output }, connectionLocal: true } });
          state.request = fullInput;
          state.response = output === null ? null : { id: response.id, output };
          if (output === null) onDiagnostic?.({ event: "continuation_baseline_unavailable",
            conversationId: sessionId });
          state.canContinue = true;
          const cachedTokens = response.usage?.input_tokens_details?.cached_tokens;
          if (Number.isSafeInteger(cachedTokens) && cachedTokens >= 0) {
            onDiagnostic?.({ event: "cache_usage", conversationId: sessionId,
              cachedTokens, inputTokens: response.usage?.input_tokens ?? null });
          }
          // Commit completed transport state BEFORE delivery to the local client.
          // Its crash/backpressure error cannot undo upstream completion. Never
          // execute tools here: this snapshot is only a future-prefix candidate.
          keep = true;
          await emit(event);
          return;
        }
        if (event.type === "error"
            && event.error?.code === "websocket_connection_limit_reached") {
          // Preserve the provider's exact error event for the caller. This
          // generation may have begun: no replay on a new socket here.
          connectionLimitReached = true;
        }
        await emit(event);
        if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") return;
      }
    } finally {
      socket.off("message", onMessage);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
      state.busy = false;
      // A healthy socket remains available until the next request checks its
      // age. Failures retire the socket, not the caller-owned conversation.
      if (!keep || stopped)
        retireConnection(sessionId, state, stopped ? "gateway_stopped"
          : signal.aborted ? "request_cancelled"
          : connectionLimitReached ? "provider_connection_limit_reached"
          : "response_not_completed");
    }
  }

  function stop() {
    stopped = true;
    for (const [id, state] of sessions) retireConnection(id, state, "gateway_stopped");
    sessions.clear();
    turnRouting.clear();

  }
  return { stream, stop };
}

// WebSocket and gateway route the same authenticated logical turn.
/** Compatibility for old callers only. Native loop_id is the authoritative
 * boundary; user content/index can change on compaction or steering. */
export function visibleTurn(request) {
  for (let i = request.input.length - 1; i >= 0; i--) {
    const item = request.input[i];
    if (item?.role === "user") return createHash("sha256").update(`${i}:${JSON.stringify(item)}`).digest("hex");
  }
  return null;
}

/** Gateway's local authenticated transport boundary. Native Session Runtime
 * emits X-HH-Loop-Id once per logical processing loop, unchanged across
 * Requests, tools and retries. This is NOT Harness's per-Request turn_id,
 * NOT conversation/session ID and is never forwarded to the model. */
export function requestTurn(req, payload) {
  const id = req.headers["x-hh-loop-id"];
  if (id === undefined) return visibleTurn(payload);
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) {
    const error = new TypeError("Invalid X-HH-Loop-Id header");
    error.status = 400;
    throw error;
  }
  return "loop:" + id;
}

/** Owns gateway-private routing hints only, never canonical history or tools. */
export function createCodexTurnRouting({ cacheState = null } = {}) {
  const states = new Map();
  return {
    begin(owner, sessionId, turn) {
      let state = states.get(sessionId);
      if (!state || state.owner !== owner) {
        // Restore on process startup, not on an observed authentication switch.
        const saved = state ? null : cacheState?.load(owner, sessionId)?.turnRouting;
        state = { owner, turn, token: saved?.turn === turn ? saved.token : null };
        if (state.token !== null && (typeof state.token !== "string" || !state.token
            || /[^\x20-\x7e]/.test(state.token))) throw new Error("Invalid persisted Codex turn routing token");
        cacheState?.save(owner, sessionId, { turnRouting: { turn, token: state.token } });
        states.set(sessionId, state);
      }
      if (state.turn !== turn) {
        cacheState?.save(owner, sessionId, { turnRouting: { turn, token: null } });
        state.turn = turn; state.token = null;
      }
      // Like Codex OnceLock: never replace the first token of the same turn.
      return {
        token: () => state.token,
        capture(token) {
          if (state.token !== null || !turn || typeof token !== "string" || !token
              || /[^\x20-\x7e]/.test(token)) return;
          cacheState?.save(owner, sessionId, { turnRouting: { turn, token } });
          state.token = token;
        },
      };
    },
    clear() { states.clear(); },
  };
}

// request: model catalog and deterministic Responses wire belong to the authenticated WebSocket owner.
// Codex-specific wire shaping lives in this plugin, not in HH Session.
// The gateway accepts Responses JSON; it does NOT translate Chat Completions.

// Match Codex's thread-scoped UUIDv5 developer-prefix identity. Provider
// response IDs remain owned by upstream; this only labels generated prefixes.
const UUID_NAMESPACE_OID = "6ba7b812-9dad-11d1-80b4-00c04fd430c8";

// serde_json in Codex serializes JSON object maps in key order. Match its
// deterministic wire representation so a reconstructed tool schema cannot
// change the cached prompt prefix merely due to property insertion order.
export function serializeCodexWire(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0));
  });
}

/** A diagnostic fingerprint of the cache-relevant static request prefix.
 * Never hash the changing conversation body or persist provider response IDs.
 * Matching hashes confirm only these static fields match, not a cache hit. */
export function cachePrefixFingerprint(request) {
  const prefix = [];
  for (const item of request.input ?? []) {
    if (item?.role !== "developer" && item?.role !== "system"
        && item?.type !== "additional_tools") break;
    prefix.push(item);
  }
  return createHash("sha256").update(serializeCodexWire({
    model: request.model, tools: request.tools, instructions: request.instructions,
    prompt_cache_key: request.prompt_cache_key, prompt_cache_options: request.prompt_cache_options,
    reasoning: request.reasoning, service_tier: request.service_tier,
    tool_choice: request.tool_choice, parallel_tool_calls: request.parallel_tool_calls,
    include: request.include, prefix,
  })).digest("hex");
}

function uuidV5(content, namespace) {
  const namespaceBytes = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const bytes = createHash("sha1").update(namespaceBytes).update(content).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const value = bytes.toString("hex");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

// Run only after the authenticated HTTP boundary has resolved conversation ID.
// This changes the provider wire copy, never Session V2 history or persisted DB.
export function identifyLitePrefix(request, conversationId) {
  if (typeof conversationId !== "string" || !conversationId
      || !Array.isArray(request.input)) return request;
  const prefix = request.input[0];
  const namespace = uuidV5(Buffer.from(conversationId), UUID_NAMESPACE_OID);
  let instructionsIndex = 0;
  if (isResponsesLiteModel(request.model) && prefix?.type === "additional_tools"
      && prefix.role === "developer") {
    if (prefix.id === undefined) {
      prefix.id = "at_" + uuidV5(Buffer.from(serializeCodexWire(prefix.tools ?? [])), namespace);
    }
    instructionsIndex = 1;
  }
  const instructions = request.input[instructionsIndex];
  if (instructions?.type === "message" && instructions.role === "developer"
      && instructions.id === undefined && instructions.content?.length === 1
      && instructions.content[0]?.type === "input_text"
      && typeof instructions.content[0].text === "string") {
    instructions.id = "msg_" + uuidV5(Buffer.from(instructions.content[0].text), namespace);
  }
  return request;
}
const ALLOWED = new Set([
  "model", "input", "instructions", "tools", "tool_choice",
  "stream", "store", "reasoning", "service_tier", "include",
  "prompt_cache_key", "prompt_cache_options", "client_metadata", "text", "parallel_tool_calls",
]);
const SERVER_ITEM_ID = /^(?:rs|fc|resp|msg)_/;
// 9Router Codex registry: these models use the Responses Lite input prefix.
const RESPONSES_LITE_MODELS = new Set(["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"]);
const HOSTED_TOOL_TYPES = new Set([
  "image_generation", "web_search", "web_search_preview", "file_search",
  "computer", "computer_use_preview", "code_interpreter", "mcp",
  "local_shell", "tool_search", "namespace", "custom",
]);
// The model should be able to call image generation without requiring the user
// to enable it first. This advertises a capability; it never forces a call.
const AUTO_IMAGE_TOOL = Object.freeze({ type: "image_generation", action: "auto" });

function withAutoImageTool(tools) {
  if (tools.some(tool => tool?.type === "image_generation")) return tools;
  return [...tools, { ...AUTO_IMAGE_TOOL }];
}

function normalizeParameters(value, responsesLite = false) {
  if (Array.isArray(value)) return value.map(item => normalizeParameters(item, responsesLite));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "pattern" && typeof item === "string" && item.includes("\\p{")) continue;
    // Codex Responses Lite rejects tool schemas containing JSON Schema
    // negation (SSE: "response protection is unavailable"), even if the tool
    // is never called. Keep the canonical tool definition and native argument
    // validation untouched; normalize ONLY its copy sent to Lite upstream.
    if (responsesLite && key === "not") continue;
    result[key] = normalizeParameters(item, responsesLite);
  }
  return result;
}

function normalizeTools(tools, responsesLite = false) {
  if (!Array.isArray(tools)) return undefined;
  return tools.map((tool) => {
    if (!tool || typeof tool !== "object") throw new Error("Invalid tool definition");
    if (tool.type !== "function") {
      if (!HOSTED_TOOL_TYPES.has(tool.type)) throw new TypeError("Unsupported Codex tool type");
      return tool;
    }
    const fn = tool.function || tool;
    if (typeof fn.name !== "string" || !fn.name.trim()) throw new Error("Invalid function name");
    const result = { type: "function", name: fn.name };
    if (typeof fn.description === "string") result.description = fn.description;
    result.parameters = normalizeParameters(fn.parameters || { type: "object", properties: {} }, responsesLite);
    if (typeof fn.strict === "boolean") result.strict = fn.strict;
    return result;
  });
}

export function upstreamModelId(model) {
  if (model === CODEX_COMPACTION_TEST_MODEL_ID) return CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID;
  let upstream = model.startsWith("codex/") ? model.slice(6) : model;
  // 9Router [1m] and -review names are virtual aliases, not upstream IDs.
  upstream = upstream.replace(/\[1m\]$/, "");
  if (upstream.endsWith("-review") && upstream !== "codex-auto-review") {
    upstream = upstream.slice(0, -"-review".length);
  }
  return upstream;
}

export function isResponsesLiteModel(model) {
  return RESPONSES_LITE_MODELS.has(upstreamModelId(model));
}

/** Extended cache lifetime is an explicit opt-in: the OAuth Codex backend is
 * not the public Responses API, and may reject this newer API option. Never
 * attach it to older or unknown model families; never override caller options. */
export function applyPromptCacheTtl(request, ttl) {
  if (ttl === undefined || ttl === "") return request;
  if (ttl !== "30m" && ttl !== "12h")
    throw new TypeError("CODEX_GATEWAY_PROMPT_CACHE_TTL must be 30m or 12h");
  if (request.prompt_cache_options !== undefined) return request;
  if (!/^gpt-(?:5\.(?:[6-9]|[1-9][0-9]+)|[6-9](?:\.[0-9]+)?)(?:-|$)/.test(request.model))
    return request;
  request.prompt_cache_options = { ttl };
  return request;
}

export function toCodexRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("Responses request must be a JSON object");
  }
  if (typeof request.model !== "string" || !request.model.trim()) {
    throw new Error("Responses request requires a model");
  }
  const output = {};
  for (const key of ALLOWED) {
    if (request[key] !== undefined) output[key] = structuredClone(request[key]);
  }
  output.model = upstreamModelId(output.model);
  if (!output.model.trim()) throw new Error("Empty upstream Codex model name");
  output.stream = true;
  output.store = false;
  if (typeof output.input === "string") {
    output.input = [{ role: "user", content: [{ type: "input_text", text: output.input }] }];
  }
  if (!Array.isArray(output.input) || !output.input.length) {
    throw new Error("Responses request requires non-empty input");
  }
  output.input = output.input.filter((item) => {
    if (typeof item === "string") return !SERVER_ITEM_ID.test(item);
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    if (item.type === "item_reference") return false;
    // Stateless reasoning requires the *original* output item, including its
    // server ID and opaque encrypted_content. Only local input messages should
    // have borrowed server IDs stripped, never replayed provider output.
    const nativeResponseItem = item.type === "reasoning"
      || item.type === "function_call"
      || (item.type === "message" && item.role === "assistant");
    if (!nativeResponseItem && typeof item.id === "string"
        && SERVER_ITEM_ID.test(item.id)) delete item.id;
    if (item.role === "system") item.role = "developer";
    return true;
  });
  if (!output.input.length) throw new Error("Responses input contained only server-side references");
  if (output.tools !== undefined) output.tools = normalizeTools(output.tools, isResponsesLiteModel(output.model));
  const autoImage = output.tool_choice !== "none";
  if (autoImage) output.tools = withAutoImageTool(Array.isArray(output.tools) ? output.tools : []);
  if (output.reasoning && typeof output.reasoning === "object") {
    if (!isResponsesLiteModel(output.model) && !output.reasoning.summary) {
      output.reasoning.summary = "auto";
    }
    if (output.reasoning.effort && output.reasoning.effort !== "none") {
      output.include = Array.from(new Set([
        ...(Array.isArray(output.include) ? output.include : []),
        "reasoning.encrypted_content",
      ]));
    }
  }
  // Codex OAuth currently routes its hosted image tool to gpt-image-2-codex.
  // That image model rejects complexity, while Responses propagates the
  // top-level reasoning.effort to image complexity even when the image tool
  // did not specify it. The upstream bug is triggered when the model elects
  // to draw. Omitting effort keeps auto image generation available and lets
  // the text model use the provider's default reasoning level. Preserve the
  // caller-owned request and the stateless encrypted-reasoning include.
  // Once Codex exposes an effective image-model capability contract, this
  // compatibility policy can be replaced with that provider signal.
  if (autoImage && output.reasoning && typeof output.reasoning === "object") {
    delete output.reasoning.effort;
  }
  if (output.service_tier && output.service_tier !== "priority") {
    if (output.service_tier === "fast") output.service_tier = "priority";
    else delete output.service_tier;
  }
  if (isResponsesLiteModel(output.model)) {
    // Codex Responses Lite transports tools + instructions as developer input
    // prefix items rather than the usual top-level Responses fields.
    const prefix = [];
    const existing = output.input.find(item => item?.type === "additional_tools");
    if (!existing) {
      prefix.push({
        type: "additional_tools",
        role: "developer",
        tools: Array.isArray(output.tools) ? output.tools : [],
      });
      if (typeof output.instructions === "string" && output.instructions.trim()) {
        prefix.push({
          type: "message", role: "developer",
          content: [{ type: "input_text", text: output.instructions }],
        });
      }
    } else if (autoImage) {
      // Preserve the caller's previous developer prefix while offering the
      // auto image tool exactly once on the wire.
      existing.tools = withAutoImageTool(Array.isArray(existing.tools) ? existing.tools : []);
    }
    // A replayed tools prefix does not imply the base instructions are
    // present. Keep the canonical instruction text on the provider wire.
    if (existing && typeof output.instructions === "string" && output.instructions.trim()
        && !output.input.some(item => item?.type === "message" && item.role === "developer"
          && item.content?.length === 1 && item.content[0]?.type === "input_text"
          && item.content[0].text === output.instructions)) {
      output.input.splice(output.input.indexOf(existing) + 1, 0, {
        type: "message", role: "developer",
        content: [{ type: "input_text", text: output.instructions }],
      });
    }
    output.input.unshift(...prefix);
    output.instructions = "";
    output.tools = null;
    output.tool_choice ||= "auto";
    // The Codex Responses Lite endpoint rejects parallel_tool_calls=true.
    // Keep this compatibility constraint local to the Lite wire format,
    // regardless of the caller's preference; Full Responses is unaffected.
    output.parallel_tool_calls = false;
    output.reasoning = {
      ...(output.reasoning || (autoImage ? {} : { effort: "medium" })),
      context: "all_turns",
    };
    if (autoImage || (output.reasoning.effort && output.reasoning.effort !== "none")) {
      output.include = Array.from(new Set([
        ...(Array.isArray(output.include) ? output.include : []),
        "reasoning.encrypted_content",
      ]));
    }
  } else {
    // Codex builds base instructions as a deterministic developer prefix for
    // both Responses variants. Do not rely on the top-level instructions
    // field for Full Responses after a process restart.
    if (typeof output.instructions === "string" && output.instructions.trim()) {
      const alreadyPresent = output.input[0]?.role === "developer"
        && output.input[0]?.type === "message"
        && output.input[0]?.content?.length === 1
        && output.input[0].content[0]?.type === "input_text"
        && output.input[0].content[0].text === output.instructions;
      if (!alreadyPresent) output.input.unshift({
        type: "message", role: "developer",
        content: [{ type: "input_text", text: output.instructions }],
      });
    }
    delete output.instructions;
    // Full Responses supports native parallel function calls. Preserve an
    // explicit caller preference; otherwise enable batching on this lane.
    output.parallel_tool_calls ??= true;
  }
  return output;
}
