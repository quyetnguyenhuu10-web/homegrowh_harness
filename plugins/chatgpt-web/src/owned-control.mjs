import { createServer } from "node:http";
import { randomUUID, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SESSION_ID = /^[0-9a-z-]{8,64}$/;
const INPUT_ID = /^[0-9a-f-]{36}$/;
const MAX_TEXT_BYTES = 12 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function constantTimeToken(received, wanted) {
  if (typeof received !== "string" || typeof wanted !== "string") return false;
  const a = Buffer.from(received), b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}
function isText(text) {
  return typeof text === "string" && Buffer.byteLength(text) <= MAX_TEXT_BYTES;
}
function confirmedChatUrl(url) {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    // Match CoS's page-owned conversation path, including a project chat.
    // Share links and generic New Chat pages do not identify a writable turn.
    return parsed.origin === "https://chatgpt.com" &&
      /^\/(?:g\/[^/]+\/)?c\/[0-9a-f-]{8,64}(?:\/|$)/i.test(parsed.pathname);
  } catch { return false; }
}
function chatConversationId(url) {
  if (!confirmedChatUrl(url)) return null;
  const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(new URL(url).pathname);
  return match?.[1]?.toLowerCase() ?? null;
}

/** Browser-control and event recording are owned by Harness, not a third-party
 * app. COS-compatible public METHODS are an adapter migration boundary only;
 * no COS process, API, extension, storage or authentication is consulted.
 * Every revision is stored with its actual full text (never truncated). */
export class OwnedWebControl {
  constructor({ port = 20133, token, path = join(homedir(), ".homegrowh", "chatgpt-web", "owned-control.json"),
    now = () => Date.now() } = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError("Invalid control port");
    if (typeof token !== "string" || token.length < 40) throw new TypeError("Missing extension pairing token");
    this.port = port; this.token = token; this.path = path; this.now = now;
    this.sessionsById = new Map(); this.tasks = new Map(); this.seq = new Map();
    this.extensionSeenAt = 0; this.started = false; this.server = null;
    this.saveChain = Promise.resolve();
    this.toolBarriers = new Map();
  }

  async load() {
    if (this.started) return;
    this.started = true;
    let value;
    try { value = JSON.parse(await readFile(this.path, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (value?.version !== 1 || !Array.isArray(value.sessions) || !Array.isArray(value.tasks))
      throw problem("Corrupt owned web control journal", 500);
    for (const session of value.sessions) {
      if (!SESSION_ID.test(session.id) || !Array.isArray(session.events))
        throw problem("Corrupt owned web control session", 500);
      this.sessionsById.set(session.id, session);
      this.seq.set(session.id, Math.max(0, ...session.events.map(x => x.seq ?? 0)));
    }
    let legacyUnresolved = false;
    for (const task of value.tasks) {
      if (!INPUT_ID.test(task.id) || !SESSION_ID.test(task.sessionId))
        throw problem("Corrupt owned web control delivery", 500);
      // A sent task cannot be resent on restart: the browser may already have
      // submitted the message. Preserve it and wait for DOM recovery or fail.
      // Earlier Owned versions persisted claimed without a dispatch owner or
      // pre-click checkpoint. That legacy state is fundamentally ambiguous:
      // report the unresolved delivery instead of holding the Session V2
      // conversation indefinitely or replaying a potentially clicked prompt.
      if (task.state === "claimed" && !task.sendCheckpoint && !task.sendOwner) {
        task.state = "failed";
        task.delivery = "failed";
        task.error = "Unresolved legacy browser Send: previous backend had no click checkpoint. " +
          "The prompt was NOT automatically retried; inspect ChatGPT before sending again.";
        legacyUnresolved = true;
      }
      this.tasks.set(task.id, task);
    }
    if (legacyUnresolved) await this.save();
  }

  async save() {
    const value = { version: 1, sessions: [...this.sessionsById.values()], tasks: [...this.tasks.values()] };
    this.saveChain = this.saveChain.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const target = this.path + "." + randomUUID() + ".tmp";
      await writeFile(target, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      await rename(target, this.path);
    });
    return this.saveChain;
  }

  #append(sessionId, event) {
    const session = this.sessionsById.get(sessionId);
    if (!session) throw problem("Unknown browser conversation", 404);
    const seq = (this.seq.get(sessionId) ?? 0) + 1;
    this.seq.set(sessionId, seq);
    const result = { ...event, seq, position: seq, time: this.now() };
    // Keep one canonical full-text record per assistant message. Each newer
    // revision receives a new seq but retains its original presentation slot.
    const previous = result.kind === "assistant_message"
      ? session.events.findIndex(x => x.kind === "assistant_message" &&
        x.messageId === result.messageId && x.turnId === result.turnId) : -1;
    if (previous >= 0) {
      result.position = session.events[previous].position;
      session.events[previous] = result;
    } else session.events.push(result);
    return result;
  }

  async transportStatus() {
    return { deliveryReady: this.extensionSeenAt > 0,
      blockingReason: "Homegrowh Web extension is not paired or connected" };
  }

  async sendInput({ sessionId, text, id = randomUUID(), purpose = "normal", markerToken = null } = {}) {
    await this.load();
    if (!isText(text) || !text.trim() || !INPUT_ID.test(id)) throw problem("Invalid browser prompt", 400);
    if (!["normal", "handoff", "resume"].includes(purpose) ||
        (purpose === "normal" ? markerToken !== null
          : typeof markerToken !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(markerToken) ||
            !text.startsWith(`[[HH-${purpose === "handoff" ? "HANDOFF" : "RESUME"}:${markerToken}]]\n\n`)))
      throw problem("Invalid browser continuation marker", 400);
    if (sessionId !== undefined && !SESSION_ID.test(sessionId)) throw problem("Invalid browser session", 400);
    const sid = sessionId ?? randomUUID();
    if (!this.sessionsById.has(sid)) {
      if (sessionId) throw problem("Referenced browser session is not known", 404);
      this.sessionsById.set(sid, { id: sid, events: [], activeTurnId: null,
        lastTurnEndAt: null, lastTurnOutcome: null, pageUrl: null });
    }
    const existing = this.tasks.get(id);
    if (existing) return { input: { id: existing.id, sessionId: existing.sessionId } };
    if ([...this.tasks.values()].some(x => x.sessionId === sid && !["completed", "failed"].includes(x.state)))
      throw problem("Browser session already has a pending turn", 409);
    this.tasks.set(id, { id, sessionId: sid, text, purpose, markerToken,
      state: "queued", delivery: "queued",
      deliveredSessionId: null, createdAt: this.now(), revision: 0, finalText: "", error: null });
    await this.save();
    return { input: { id, sessionId: sid } };
  }

  async inputs() {
    await this.load();
    // An ambiguous browser click is never retried, but elapsed time alone
    // cannot prove failure. Keep the claimed state until explicit receipt,
    // browser error, owner cancellation, or an administrator recovery action.
    return { inputs: [...this.tasks.values()].map(t => ({ id: t.id, state: t.state === "completed" ? "sent" : t.state,
      delivery: t.delivery, deliveredSessionId: t.deliveredSessionId,
      createdAt: t.createdAt, error: t.error, purpose: t.purpose ?? "normal",
      sendCheckpoint: t.sendCheckpoint ?? null })), total: this.tasks.size };
  }

  async sessionEvents(sessionId, { from = 0, limit = 100 } = {}) {
    await this.load();
    const session = this.sessionsById.get(sessionId);
    if (!session) throw problem("Browser session does not exist", 404);
    const events = session.events.filter(e => e.seq >= from)
      .sort((a, b) => a.seq - b.seq).slice(0, limit);
    return { events, total: session.events.length,
      nextFrom: events.reduce((value, e) => Math.max(value, e.seq + 1), from) };
  }

  async session(sessionId) {
    await this.load();
    const row = this.sessionsById.get(sessionId);
    if (!row) throw problem("Browser session does not exist", 404);
    return { session: { id: row.id, activeTurnId: row.activeTurnId,
      lastTurnEndAt: row.lastTurnEndAt, lastTurnOutcome: row.lastTurnOutcome,
      pageUrl: row.pageUrl } };
  }

  async acknowledge({ inputId, url, owner, messageId, conversationId } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task) throw problem("Unknown input receipt", 404);
    if (task.state === "failed") throw problem("Input already failed", 409);
    if (task.state === "sent" || task.state === "completed") {
      if (task.sendCheckpoint === "sent" &&
          (owner !== task.sendOwner || messageId !== task.sentMessageId))
        throw problem("Native Send receipt does not match committed browser message", 409);
      return { accepted: true, sessionId: task.sessionId };
    }
    if (task.sendCheckpoint) {
      if (task.sendCheckpoint !== "dispatched-unresolved" ||
          owner !== task.sendOwner || typeof messageId !== "string" ||
          !messageId || messageId.length > 256)
        throw problem("No matching native Send authorization and message receipt", 409);
      if (conversationId !== undefined && conversationId !== null &&
          (typeof conversationId !== "string" || !/^[0-9a-z-]{8,64}$/i.test(conversationId)))
        throw problem("Invalid browser conversation receipt", 400);
      task.sendCheckpoint = "sent";
      task.sentMessageId = messageId;
      task.browserConversationId = conversationId ?? null;
    }
    if (task.state !== "claimed" && task.state !== "queued")
      throw problem("Input has not been reserved", 409);
    const session = this.sessionsById.get(task.sessionId);
    task.state = "sent"; task.delivery = "sent"; task.deliveredSessionId = task.sessionId;
    if (confirmedChatUrl(url)) session.pageUrl = url;
    const turnId = "turn-" + inputId;
    session.activeTurnId = turnId; session.lastTurnOutcome = null;
    this.#append(task.sessionId, { kind: "user_message", inputId,
      ...(task.sentMessageId ? { messageId: task.sentMessageId } : {}),
      turnId: inputId, message: { text: task.text, chars: task.text.length, truncated: false } });
    this.#append(task.sessionId, { kind: "turn_start", turnId });
    await this.save();
    return { accepted: true, sessionId: task.sessionId };
  }

  async claim({ inputId, owner } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task) throw problem("Unknown input", 404);
    if (task.state === "claimed" && owner && task.sendOwner === owner &&
        task.sendCheckpoint === "attempted-unresolved")
      return { accepted: true, duplicate: true, sessionId: task.sessionId };
    if (task.state === "claimed") {
      if (task.sendOwner && owner !== task.sendOwner)
        throw problem("Browser preparation is owned by another document", 409);
      return { accepted: true, duplicate: true };
    }
    if (task.state !== "queued") throw problem("Input already dispatched", 409);
    if (owner !== undefined && (typeof owner !== "string" || !INPUT_ID.test(owner)))
      throw problem("Invalid browser dispatch owner", 400);
    if (owner) {
      task.sendOwner = owner;
      task.sendCheckpoint = "attempted-unresolved";
    }
    task.state = "claimed"; task.claimedAt = this.now();
    await this.save();
    return { accepted: true, sessionId: task.sessionId };
  }

  /** Recover a provably pre-dispatch preparation, with the exact durable
   * owner. Never returns a task whose Send might already have been clicked. */
  async recover({ inputId, owner, nextOwner } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task || task.state !== "claimed" || task.sendOwner !== owner ||
        task.sendCheckpoint !== "attempted-unresolved")
      throw problem("Browser Send is not safe to reprepare", 409);
    if (nextOwner !== undefined) {
      if (typeof nextOwner !== "string" || !INPUT_ID.test(nextOwner) ||
          nextOwner === owner)
        throw problem("Invalid replacement browser dispatch owner", 400);
      // A restart may have lost the authorization HTTP request. Atomically
      // revoke the old owner before allowing re-preparation: even a delayed
      // /v1/authorize from the old worker will now be rejected.
      task.sendOwner = nextOwner;
      await this.save();
    }
    const session = this.sessionsById.get(task.sessionId);
    return { task: { id: task.id, sessionId: task.sessionId, text: task.text,
      purpose: task.purpose ?? "normal", markerToken: task.markerToken ?? null,
      pageUrl: session?.pageUrl ?? null,
      hasAcceptedTurn: session?.events.some(event => event.kind === "user_message") === true } };
  }

  /** Read-only inspection after native Send may have clicked.
   * This NEVER grants permission to send the same prompt again. */
  async reconcile({ inputId, owner } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task || task.state !== "claimed" || task.sendOwner !== owner ||
        task.sendCheckpoint !== "dispatched-unresolved")
      throw problem("No ambiguous browser Send owned by this document", 409);
    return { task: { id: task.id, text: task.text, sessionId: task.sessionId } };
  }

  /** Abandon a HANDOFF only when no native click could have happened.
   * A dispatched/accepted HANDOFF keeps its durable token until an explicit
   * recovery, never releases it based merely on elapsed time or connection loss. */
  async cancelUnsentHandoff(markerToken) {
    await this.load();
    const entries = [...this.tasks.values()].filter(task =>
      task.purpose === "handoff" && task.markerToken === markerToken);
    if (entries.some(task => ["sent", "completed"].includes(task.state) ||
        ["dispatched-unresolved", "sent"].includes(task.sendCheckpoint)))
      return { cancelled: false };
    for (const task of entries) {
      if (task.state === "failed") continue;
      task.state = "failed";
      task.delivery = "failed";
      task.error = "Handoff cancelled before native Send";
    }
    if (entries.length) await this.save();
    return { cancelled: true };
  }

  /** Source chat may finish HANDOFF after the Responses socket dies.
   * Expose only an immutable, completed, journaled summary to the trusted
   * in-process provider; never grant Send or retry an ambiguous browser click. */
  async handoffStatus(markerToken) {
    await this.load();
    if (typeof markerToken !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(markerToken))
      throw problem("Invalid browser handoff token", 400);
    const task = [...this.tasks.values()].find(item =>
      item.purpose === "handoff" && item.markerToken === markerToken);
    if (!task) return { state: "missing" };
    if (task.state === "completed" && typeof task.finalText === "string" &&
        task.finalText.trim() && task.finalText.length <= 48_000)
      return { state: "completed", sessionId: task.sessionId, summary: task.finalText };
    return { state: task.state, sessionId: task.sessionId };
  }

  /** Destination checkpoint evidence. A lost Responses socket cannot grant
   * a second RESUME Send into another new ChatGPT conversation. */
  async resumeStatus(markerToken) {
    await this.load();
    if (typeof markerToken !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(markerToken))
      throw problem("Invalid browser resume token", 400);
    const task = [...this.tasks.values()].find(item =>
      item.purpose === "resume" && item.markerToken === markerToken);
    return task ? { state: task.state, sessionId: task.sessionId,
      sendCheckpoint: task.sendCheckpoint ?? null } : { state: "missing" };
  }

  /** CoS-style durable fence: called only by the leased content document from
   * CLF_DOM.send.beforeSend, when the native Send control is actually ready.
   * Once written, a missing response is ambiguous and must NEVER be replayed. */
  async authorize({ inputId, owner } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task || task.state !== "claimed" || task.sendCheckpoint !== "attempted-unresolved" ||
        !owner || owner !== task.sendOwner)
      throw problem("Send authorization is not owned or was already dispatched", 409);
    task.sendCheckpoint = "dispatched-unresolved";
    task.dispatchedAt = this.now();
    await this.save();
    return { authorized: true, inputId };
  }

  async snapshot({ inputId, revision, text, final = false, sha256, url,
    messageId, settled = false } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task) throw problem("Unknown input snapshot", 404);
    if (task.state === "queued" || task.state === "claimed")
      throw problem("Input was not acknowledged", 409);
    if (task.state === "failed") throw problem("Input already failed", 409);
    // The Chrome tab ID is not a conversation identity. SPA navigation can
    // reuse the same tab for a different ChatGPT chat while the watcher lives.
    const observedChat = chatConversationId(url);
    if (task.browserConversationId && observedChat &&
        observedChat !== task.browserConversationId.toLowerCase())
      throw problem("Snapshot belongs to a different ChatGPT conversation", 409);
    if (!Number.isSafeInteger(revision) || revision <= 0 || !isText(text)) throw problem("Invalid full-text snapshot", 400);
    const digest = createHash("sha256").update(text, "utf8").digest("hex");
    if (sha256 !== undefined && sha256 !== digest)
      throw problem("Browser/Control text SHA-256 mismatch", 422);
    // Chrome may lose the HTTP acknowledgement AFTER this completed message
    // was durably saved. Retrying the identical stable message (possibly with
    // a higher local revision) must be idempotent, including a final message
    // when the browser turn was already marked completed. Never reappend it.
    const committed = settled === true && Array.isArray(task.segments)
      ? task.segments.find(segment => segment.id === messageId) : null;
    if (committed && committed.text === text &&
        (!final || (task.state === "completed" &&
          task.segments.at(-1)?.id === messageId))) {
      return { accepted: true, duplicate: true, revision: task.revision,
        characters: text.length, bytes: Buffer.byteLength(text),
        sha256: digest, completed: task.state === "completed" };
    }
    if (revision <= task.revision) {
      if (revision === task.revision && text === task.finalText)
        return { accepted: true, duplicate: true, sha256: digest };
      throw problem("Out-of-order or conflicting browser snapshot", 409);
    }
    if (task.state === "completed") throw problem("Cannot revise a completed browser answer", 409);
    // A settled browser message is immutable. Accept it once per exact
    // message ID and append to the canonical transcript; reattached Chrome
    // watchers may safely replay the same segment after MV3 suspension.
    // The legacy whole-text snapshot path remains supported for compatibility.
    let canonical = text;
    let newSegment = true;
    if (settled === true) {
      if (task.revision > 0 && !Array.isArray(task.segments))
        throw problem("Cannot mix mutable and immutable assistant snapshots", 409);
      if (typeof messageId !== "string" || messageId.length < 1 || messageId.length > 256)
        throw problem("Completed assistant segment requires a stable message ID", 400);
      const parts = task.segments ?? [];
      const previous = parts.find(item => item.id === messageId);
      if (previous) {
        if (previous.text !== text) throw problem("Completed browser message changed after commit", 409);
        newSegment = false;
      }
      const updated = previous ? parts : [...parts, { id: messageId, text }];
      canonical = updated.map(item => item.text).join("\n\n");
      if (!isText(canonical)) throw problem("Completed browser transcript exceeds size limit", 413);
      task.segments = updated;
    } else if (Array.isArray(task.segments)) {
      throw problem("Cannot revise completed assistant segments with a mutable snapshot", 409);
    }
    task.revision = revision; task.finalText = canonical; task.sha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
    // The first native user-message receipt can predate the /c/<id> route.
    // Subsequent immutable browser snapshots are permitted to hydrate that
    // location; never persist a generic New Chat URL as a session identity.
    if (confirmedChatUrl(url)) this.sessionsById.get(task.sessionId).pageUrl = url;
    const turnId = "turn-" + inputId;
    if (newSegment || final) {
      this.#append(task.sessionId, { kind: "assistant_message", turnId, messageId: "answer-" + inputId,
        final: !!final, message: { text: canonical, chars: canonical.length,
          truncated: false, settled: settled === true,
          ...(settled === true ? { segments: task.segments.map(item =>
            ({ id: item.id, length: item.text.length })) } : {}) } });
    }
    if (final) {
      task.state = "completed";
      const session = this.sessionsById.get(task.sessionId);
      session.activeTurnId = null; session.lastTurnOutcome = "completed";
      session.lastTurnEndAt = this.now();
      this.#append(task.sessionId, { kind: "turn_end", turnId, outcome: "completed" });
    }
    await this.save();
    return { accepted: true, revision, characters: text.length,
      bytes: Buffer.byteLength(text), sha256: digest, completed: !!final };
  }

  async fail({ inputId, message } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task) throw problem("Unknown input", 404);
    if (task.state === "completed") throw problem("Cannot fail completed input", 409);
    if (task.sendCheckpoint === "dispatched-unresolved" || task.sendCheckpoint === "sent")
      throw problem("Ambiguous native Send cannot be failed or replayed without receipt", 409);
    task.state = "failed"; task.delivery = "failed"; task.error = String(message ?? "Browser delivery failed").slice(0, 800);
    const barrier = this.toolBarriers.get(inputId);
    if (barrier) {
      barrier.reject(problem("Browser delivery failed while synchronizing tool order", 409));
      this.toolBarriers.delete(inputId);
    }
    const session = this.sessionsById.get(task.sessionId);
    session.activeTurnId = null; session.lastTurnOutcome = "failed";
    session.lastTurnEndAt = this.now();
    if (task.deliveredSessionId) this.#append(task.sessionId, {
      kind: "turn_end", turnId: "turn-" + inputId, outcome: "failed" });
    await this.save();
    return { accepted: true };
  }

  /** A native MCP call must not overtake earlier authored commentary in
   * append-only Session V2 SSE. Ask the SAME browser watcher to inspect the
   * source-ordered ChatGPT turn after the matching tool step becomes visible.
   * This is an event acknowledgement, not a guessed quiet-time delay. */
  async beforeTool({ inputId, toolIndex, signal } = {}) {
    await this.load();
    const task = this.tasks.get(inputId);
    if (!task || !["sent", "completed"].includes(task.state) ||
        !Number.isSafeInteger(toolIndex) || toolIndex < 1)
      throw problem("Tool ordering barrier has no accepted browser turn", 409);
    if (this.toolBarriers.has(inputId))
      throw problem("Tool ordering barrier is already pending", 409);
    if (signal?.aborted) throw problem("Tool ordering was cancelled", 499);
    const id = randomUUID();
    let onAbort;
    const result = new Promise((resolve, reject) => {
      this.toolBarriers.set(inputId, { id, toolIndex, resolve, reject });
      if (signal) {
        onAbort = () => reject(problem("Tool ordering was cancelled", 499));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
    });
    try { return await result; }
    finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (this.toolBarriers.get(inputId)?.id === id) this.toolBarriers.delete(inputId);
    }
  }

  async pendingTool({ inputId } = {}) {
    const pending = this.toolBarriers.get(inputId);
    return pending ? { id: pending.id, toolIndex: pending.toolIndex } : null;
  }

  async acknowledgeTool({ inputId, id } = {}) {
    const pending = this.toolBarriers.get(inputId);
    const task = this.tasks.get(inputId);
    if (!pending || pending.id !== id || task?.state !== "sent")
      throw problem("Unknown or stale tool ordering barrier", 409);
    const segments = Array.isArray(task.segments)
      ? task.segments.map(x => ({ id: x.id, text: x.text })) : [];
    // The durable snapshots MUST already exist before the watcher may ACK.
    // The gateway will synchronously replay these exact segments before the
    // function_call SSE item; no background polling race remains.
    pending.resolve({ segments });
    this.toolBarriers.delete(inputId);
    return { accepted: true };
  }

  async nextTask() {
    await this.load();
    this.extensionSeenAt = this.now();
    const task = [...this.tasks.values()].find(x => x.state === "queued");
    if (!task) return { task: null };
    const session = this.sessionsById.get(task.sessionId);
    return { task: { id: task.id, sessionId: task.sessionId, text: task.text,
      purpose: task.purpose ?? "normal", markerToken: task.markerToken ?? null,
      pageUrl: session.pageUrl,
      hasAcceptedTurn: session.events.some(event => event.kind === "user_message") } };
  }

  async #handle(req, res) {
    // Automatic Chrome companion pairing, adapted from the CoS /hello-/pair
    // pattern. The bearer is handed only to an extension-origin request on
    // loopback, never to chatgpt.com/page JavaScript. Protected routes retain
    // their existing bearer requirement.
    const origin = req.headers.origin;
    const fromExtension = typeof origin === "string" &&
      /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
    if (fromExtension) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
    }
    const reply = (code, value) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(code, { "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(value));
    };
    try {
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress))
        throw problem("Local extension transport only", 403);
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "OPTIONS" && fromExtension) return reply(204, {});
      if (req.method === "GET" && url.pathname === "/v1/hello")
        return reply(200, { app: "homegrowh-web-bridge", protocol: 1,
          sendProtocol: 2, autoPair: true, controlPort: this.port });
      if (req.method === "POST" && url.pathname === "/v1/pair") {
        if (!fromExtension || req.headers["content-type"] !== "application/json")
          throw problem("Pairing is restricted to the Chrome companion extension", 403);
        // One stable machine-local browser bearer; re-pairing while an active
        // watcher exists cannot rotate tokens and lose a pending tool result.
        return reply(200, { ok: true, protocol: 1, token: this.token });
      }
      if (origin && !fromExtension) throw problem("Untrusted browser origin", 403);
      if (!constantTimeToken(req.headers.authorization?.replace(/^Bearer\s+/i, ""), this.token))
        throw problem("Invalid pairing token", 401);
      if (req.method === "GET" && url.pathname === "/v1/next") return reply(200, await this.nextTask());
      if (req.method === "GET" && url.pathname === "/v1/send-protocol")
        return reply(200, { sendProtocol: 2 });
      // Read-only observability for the Desktop setup wizard. Only Chrome
      // polling may change extensionSeenAt; opening the wizard never fakes a
      // browser connection. Return no token, session, or message content.
      if (req.method === "GET" && url.pathname === "/v1/status") {
        const lastSeenAt = this.extensionSeenAt || null;
        const seenRecently = lastSeenAt !== null && this.now() - lastSeenAt < 60_000;
        return reply(200, { ok: true, protocol: 1, control: "homegrowh-owned",
          browserSeenRecently: seenRecently, lastSeenAt });
      }
      if (req.method === "GET" && url.pathname === "/v1/health") {
        this.extensionSeenAt = this.now();
        return reply(200, { ok: true, protocol: 1, control: "homegrowh-owned", pending:
          [...this.tasks.values()].filter(x => x.state === "queued").length });
      }
      const routes = new Map([["/v1/claim", this.claim],
        ["/v1/recover", this.recover],
        ["/v1/reconcile", this.reconcile],
        ["/v1/authorize", this.authorize],
        ["/v1/receipt", this.acknowledge], ["/v1/snapshot", this.snapshot],
        ["/v1/fail", this.fail], ["/v1/tool/pending", this.pendingTool],
        ["/v1/tool/ack", this.acknowledgeTool]]);
      if (req.method !== "POST" || !routes.has(url.pathname)) throw problem("Unknown control endpoint", 404);
      let bytes = 0; const chunks = [];
      for await (const part of req) {
        bytes += part.length;
        if (bytes > MAX_JSON_BYTES) throw problem("Control API message too large", 413);
        chunks.push(part);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw problem("Invalid JSON", 400); }
      return reply(200, await routes.get(url.pathname).call(this, body));
    } catch (error) { return reply(error.status ?? 500, { error: error.message }); }
  }

  async start() {
    if (this.server) throw problem("Owned control already started", 409);
    await this.load();
    const server = createServer((req, res) => { void this.#handle(req, res); });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    });
    this.server = server;
    return { endpoint: `http://127.0.0.1:${server.address().port}`, protocol: 1 };
  }
  async stop() {
    for (const barrier of this.toolBarriers.values())
      barrier.reject(problem("Browser Control API stopped", 503));
    this.toolBarriers.clear();
    if (!this.server) return;
    const server = this.server; this.server = null;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await this.saveChain;
  }
}

export async function ownedExtensionToken(path = join(homedir(), ".homegrowh", "chatgpt-web", "extension-token")) {
  let value;
  try { value = (await readFile(path, "utf8")).trim(); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    value = randomBytes(32).toString("base64url");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try { await writeFile(path, value, { mode: 0o600, flag: "wx" }); }
    catch (e) { if (e.code !== "EEXIST") throw e; value = (await readFile(path, "utf8")).trim(); }
  }
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(value)) throw problem("Invalid owned extension token", 500);
  return value;
}
