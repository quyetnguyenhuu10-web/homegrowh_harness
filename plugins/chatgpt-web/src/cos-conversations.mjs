import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { randomBytes } from "node:crypto";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const SESSION_ID = /^[0-9a-z-]{8,64}$/;
const CHECKPOINT_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

export function validateHarnessConversationId(id) {
  if (typeof id !== "string" || !CONVERSATION_ID.test(id))
    throw new TypeError("Invalid trusted Harness conversation_id");
  return id;
}

/** One Harness conversation owns successive ChatGPT conversation segments.
 * Only the confirmed IDs and a compaction checkpoint are stored, never tool
 * tokens, credentials, or the full ChatGPT conversation transcript. */
export class CosConversations {
  constructor({ path = join(homedir(), ".homegrowh", "chatgpt-web", "cos-native-sessions.json") } = {}) {
    this.path = path;
    this.values = null;
    this.writing = Promise.resolve();
    this.busy = new Set();
  }
  async load() {
    if (this.values) return this.values;
    let raw;
    try { raw = JSON.parse(await readFile(this.path, "utf8")); }
    catch (e) {
      if (e.code === "ENOENT") { this.values = Object.create(null); return this.values; }
      throw e;
    }
    if (!raw || raw.version !== 1 || !raw.sessions || typeof raw.sessions !== "object"
      || Array.isArray(raw.sessions)) throw new Error("Invalid COS conversation routing database");
    const parsed = Object.create(null);
    for (const [id, entry] of Object.entries(raw.sessions)) {
      validateHarnessConversationId(id);
      // Migrate the previous one-to-one format transparently.
      const record = typeof entry === "string"
        ? { active: entry, segments: [entry], pendingSummary: null } : entry;
      if (!record || typeof record !== "object" || Array.isArray(record)
        || (record.active !== null && (typeof record.active !== "string" || !SESSION_ID.test(record.active)))
        || !Array.isArray(record.segments)
        || record.segments.some(s => typeof s !== "string" || !SESSION_ID.test(s))
        || (record.pendingSummary !== null && typeof record.pendingSummary !== "string")
        || (record.pendingToken !== undefined && !CHECKPOINT_TOKEN.test(record.pendingToken))
        || (record.handoffToken !== undefined && !CHECKPOINT_TOKEN.test(record.handoffToken)))
        throw new Error("Invalid COS session record in routing database");
      parsed[id] = { active: record.active, segments: [...record.segments],
        pendingSummary: record.pendingSummary,
        ...(record.pendingToken ? { pendingToken: record.pendingToken } : {}),
        ...(record.handoffToken ? { handoffToken: record.handoffToken } : {}) };
    }
    this.values = parsed;
    return this.values;
  }
  async getState(id) {
    const record = (await this.load())[validateHarnessConversationId(id)];
    return record ? { ...record, segments: [...record.segments] }
      : { active: null, segments: [], pendingSummary: null };
  }
  async get(id) { return (await this.getState(id)).active; }

  async mutate(id, change) {
    validateHarnessConversationId(id);
    await this.load();
    this.writing = this.writing.catch(() => {}).then(async () => {
      const previous = this.values[id] ?? { active: null, segments: [], pendingSummary: null };
      const result = change({ ...previous, segments: [...previous.segments] });
      if (!result) return;
      const next = { ...this.values, [id]: result };
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = this.path + "." + randomUUID() + ".tmp";
      try {
        await writeFile(tmp, JSON.stringify({ version: 1, sessions: next }, null, 2), { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
      this.values = Object.assign(Object.create(null), next);
    });
    return this.writing;
  }

  async set(id, sessionId) {
    validateHarnessConversationId(id);
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
      throw new TypeError("Invalid confirmed COS session ID");
    return this.mutate(id, previous => {
      if (previous.active && previous.active !== sessionId)
        throw new Error("COS conversation is already bound to a different session");
      if (previous.active === sessionId && previous.pendingSummary === null) return null;
      return { active: sessionId,
        segments: previous.segments.includes(sessionId) ? previous.segments : [...previous.segments, sessionId],
        pendingSummary: null };
    });
  }

  /** The old chat is retained. Only the next verified COS delivery may bind
   * the next segment, and it must carry this summary as its new context. */
  /** CoS-inspired durable HANDOFF identity. If a previous submission is
   * ambiguous, another provider request cannot send a duplicate prompt. */
  async beginCompaction(id, sessionId) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
      throw new TypeError("Invalid browser compaction source");
    const token = randomBytes(18).toString("base64url");
    await this.mutate(id, previous => {
      if (previous.active !== sessionId || previous.handoffToken || previous.pendingSummary)
        throw new Error("Browser compaction is already pending; refusing duplicate handoff Send");
      return { ...previous, handoffToken: token };
    });
    return token;
  }

  async abortHandoff(id, sessionId, token) {
    return this.mutate(id, previous => {
      if (previous.active !== sessionId || previous.handoffToken !== token)
        throw new Error("Cannot release an unrelated or already completed browser handoff");
      const { handoffToken: _released, ...safe } = previous;
      return safe;
    });
  }

  async compacted(id, sessionId, summary, token = null) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)
      || typeof summary !== "string" || !summary.trim() || summary.length > 48_000
      || (token !== null && !CHECKPOINT_TOKEN.test(token)))
      throw new TypeError("Invalid COS compaction checkpoint");
    return this.mutate(id, previous => {
      if (previous.active !== sessionId)
        throw new Error("COS compaction applied to a stale conversation segment");
      if (token && previous.handoffToken !== token)
        throw new Error("Browser handoff receipt belongs to another transaction");
      return { active: null, segments: previous.segments, pendingSummary: summary,
        ...(token ? { pendingToken: token } : {}) };
    });
  }
  async lock(id) {
    validateHarnessConversationId(id);
    if (this.busy.has(id)) throw Object.assign(new Error("This Harness conversation already has an active COS turn"), { status: 409 });
    this.busy.add(id);
    return () => this.busy.delete(id);
  }
}
