// SESSION_V2_TERMINAL_NOTE(2026-10-12): End-to-end IPC regression proving that
// the SAME native process accepts register -> close -> register after releasing
// and reacquiring a conversation lease. Does not provision Windows accounts
// or launch a sandbox terminal (the PTY fixture needs a configured account).
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionRuntime } from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const settings = join(root, "configs", "runtimev2.toml");
const owner = "session-v2-regression-" + process.pid;
const config = {
  model: { id: "fixture", url: "https://api.openai.com/v1/chat/completions",
    credential_signature: "fixture-unused", provider_id: "openai", protocol_id: "openai_chat",
    transport_id: "http_sse" },
  protocol: { registry_path: join(root, "configs", "model_protocol.json") },
  conversation: {
    history: [], current: { messages: [{ role: "user", content: "fixture" }] },
    compaction_prompt: "", terminal_owner_id: owner,
  },
  tools: { definitions: [], result_timeout_ms: 1000 },
  context: { limit_tokens: 1000000, compact_threshold_tokens: 1000000 },
  runtime: {
    workspace_path: root, runtime_path: settings,
    session_timeout_ms: -1, network_access: "none",
  },
};

async function call(operation, ...args) {
  const envelope = await sessionRuntime[operation](...args);
  if (envelope.error !== null)
    console.error("SESSION_V2_API_FAILURE", operation, JSON.stringify(envelope.error));
  assert.equal(envelope.error, null, JSON.stringify(envelope.error));
  return envelope.value;
}

let id;
try {
  const first = await call("openPersistentRuntime", settings, owner);
  console.log("SESSION_V2_OPENED", String(first.runtime_id));
  id = first.runtime_id;
  assert.equal(BigInt(first.next_command_id), 1n);
  const unauthorized = await sessionRuntime.registerSession(id, 1n,
    { ...config, conversation: { ...config.conversation, terminal_owner_id: "another-conversation" } });
  assert.equal(unauthorized.error?.type, "permission_denied");

  const registered = await call("registerSession", id, 1n, config);
  assert.equal(registered.state, "request");
  const prematureRelease = sessionRuntime.releasePersistentRuntime(id);
  assert.equal(prematureRelease.error?.type, "state_error",
    "A live Session must not relinquish its conversation runtime");
  const closed = await call("closeSession", id, 2n);
  assert.equal(closed.state, "closed");
  await call("releasePersistentRuntime", id);

  const second = await call("openPersistentRuntime", settings, owner);
  assert.equal(second.runtime_id, id);
  assert.equal(BigInt(second.next_command_id), 3n);
  const registeredAgain = await call("registerSession", id, 3n, config);
  assert.equal(registeredAgain.state, "request");
  await call("closeSession", id, 4n);
  await call("releasePersistentRuntime", id);

  // A cancelled Session must also release its per-Session stop source; the
  // persistent Terminal owner remains usable by the following Send.
  const third = await call("openPersistentRuntime", settings, owner);
  assert.equal(third.runtime_id, id);
  assert.equal(BigInt(third.next_command_id), 5n);
  await call("registerSession", id, 5n, config);
  const cancellation = await call("cancelSession", id, 6n);
  assert.equal(cancellation.submitted, true);
  let timer;
  let cancelled;
  try {
    cancelled = await Promise.race([
      (async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const raw = await call("streamRuntimeEvent", id);
          if (raw === null) throw new Error("Native runtime exited during cancellation");
          if (raw[2] === "sessions_v2" && raw[4] === "cancel_finished") return true;
        }
        throw new Error("Native cancel_finished event was not observed");
      })(),
      new Promise((_, reject) => { timer = setTimeout(() =>
        reject(new Error("Native cancel timeout")), 8000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(cancelled, true);
  await call("releasePersistentRuntime", id);
  const fourth = await call("openPersistentRuntime", settings, owner);
  assert.equal(BigInt(fourth.next_command_id), 7n);
  await call("registerSession", id, 7n, config);
  await call("closeSession", id, 8n);
  await call("releasePersistentRuntime", id);

  console.log("SESSION_V2_SAME_RUNTIME_ACROSS_SENDS=PASS");
  console.log("SESSION_V2_TERMINAL_OWNER_ISOLATION=PASS");
  console.log("SESSION_V2_COMMAND_ID_MONOTONIC=PASS");
  console.log("SESSION_V2_CANCEL_THEN_RESUME=PASS");
} finally {
  if (id !== undefined) {
    const shutdown = await sessionRuntime.closeRuntime(id);
    if (shutdown.error !== null) console.error("SESSION_V2_RUNTIME_SHUTDOWN_ERROR", JSON.stringify(shutdown.error));
  }
}
