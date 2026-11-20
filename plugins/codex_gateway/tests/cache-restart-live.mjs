// Explicit opt-in LIVE cache check for Codex GPT-5.6 Luna only.
// Recreates the entire gateway process between stages, never reads or writes
// the desktop's conversation database, and never persists access credentials.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { readLocalApiKey } from "../dist/backend/plugin.public.mjs";
import { CODEX } from "../dist/backend/plugin.public.mjs";
import { cachePrefixFingerprint } from "../dist/backend/websocket.mjs";

const MODEL = "codex/gpt-5.6-luna";
const INSTRUCTIONS = [
  "You are participating in a reproducible prompt-cache validation. " +
  "For every user message respond with the exact single word it requests; " +
  "do not use tools, do not elaborate.",
  ...Array.from({length: 130}, (_, i) =>
    "Stable rules " + String(i + 1).padStart(3, "0") +
    ": Keep the original complete conversation context unchanged on every " +
    "subsequent request. This developer paragraph is a deterministic benchmark " +
    "prefix; never infer any new requirement from it."),
].join("\n");
const TOOL = { type: "function", name: "benchmark_noop",
  description: "Unused stable tool schema; never call it",
  parameters: {type: "object", properties: {value: {type: "string"}},
    additionalProperties: false, required: ["value"]}};

function readSse(response) {
  if (!response.ok) return response.text().then(x => {
    throw new Error("Codex upstream HTTP " + response.status + " " + x.slice(0, 900));
  });
  return (async () => {
    const chunks = [];
    for await (const chunk of response.body ?? []) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    let completed, failed, outputItems = new Map();
    for (const frame of text.split(/\r?\n\r?\n/)) {
      const data = frame.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trim()).join("\n");
      if (!data || data === "[DONE]") continue;
      const e = JSON.parse(data);
      if (e.type === "response.output_item.done"
          && Number.isInteger(e.output_index)) outputItems.set(e.output_index, e.item);
      if (e.type === "response.completed") completed = e.response;
      if (["response.failed", "response.incomplete", "error"].includes(e.type)) failed = e;
    }
    if (failed) throw new Error("Codex SSE: " + JSON.stringify(failed).slice(0, 1200));
    if (!completed || completed.status !== "completed")
      throw new Error("No completed SSE event; response " + text.slice(-900));
    const output = Array.isArray(completed.output) ? [...completed.output] : [];
    for (const [i, item] of outputItems) output[i] = item;
    return { id: completed.id, usage: completed.usage ?? {}, output };
  })();
}

async function child(stage, path) {
  const state = JSON.parse(await readFile(path, "utf8"));
  const key = readLocalApiKey();
  if (!key) throw Error("Codex local key not accessible; use original Windows user profile");
  const requestTraces = [];
  let gateway;
  try {
    const fetchImpl = async (url, options) => {
      if (url === CODEX.endpoint) {
        const wire = JSON.parse(options.body);
        // Diagnostic-only: reproduce Codex's custom shared cache affinity.
        // Keep thread-id distinct while testing reused session routing.
        if (stage === "new_chat_shared") {
          wire.prompt_cache_key = state.conversation;
          wire.input[0].id = state.first_prefix_id;
          options = {...options, body: JSON.stringify(wire),
            headers: {...options.headers, "session-id": state.conversation}};
        }
        const prefix = wire.input[0];
        const digest = createHash("sha256").update(JSON.stringify(prefix)).digest("hex");
        requestTraces.push({
          model: wire.model,
          session_header_matches: options.headers["session-id"] === state.conversation,
          thread_header_matches: options.headers["thread-id"] === state.conversation,
          cache_key_matches: wire.prompt_cache_key === state.conversation,
          prefix_digest: digest,
          prefix_id: prefix.id,
          static_cache_fingerprint: cachePrefixFingerprint(wire),
          input_items: wire.input.length,
          transport: "http_sse",
        });
      }
      return fetch(url, options);
    };
    gateway = createGateway({
      apiKey: key, port: 0, fetchImpl, websocketMode: "off",
      // Default tests backend policy; optional opt-in tests extended lifetime.
      promptCacheTtl: process.env.CACHE_TEST_TTL || undefined,
    });
    const { endpoint } = await gateway.start();
    const send = async (label, word, newConversation = false) => {
      const conversation = newConversation ? state.other_conversation : state.conversation;
      const history = newConversation ? [] : state.history;
      const input = [...history, {
        role: "user", content: [{ type: "input_text", text: "Reply only: " + word }],
      }];
      const response = await fetch(endpoint + "?hh_conversation_id=" + conversation, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key, Accept: "text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({model: MODEL, input, instructions: INSTRUCTIONS,
          tools: [TOOL], tool_choice: "none", reasoning: {effort: "low"},
          stream: true, store: false}),
      });
      const result = await readSse(response);
      const answer = result.output.filter(x => x?.role === "assistant")
        .flatMap(x => x.content ?? []).map(x => x.text ?? "").join("");
      assert.ok(answer.includes(word), "Unexpected provider answer in " + label);
      if (!newConversation) {
        state.history.push(input[input.length - 1], ...result.output);
      }
      const wireTrace = requestTraces.at(-1);
      if (label === "cold_request") state.first_prefix_id = wireTrace.prefix_id;
      assert.equal(wireTrace.model, "gpt-5.6-luna");
      assert.equal(wireTrace.session_header_matches, !newConversation || stage === "new_chat_shared");
      assert.equal(wireTrace.cache_key_matches, !newConversation || stage === "new_chat_shared");
      const u = result.usage;
      const usage = {
        input_tokens: u.input_tokens ?? null,
        cached_tokens: u.input_tokens_details?.cached_tokens ?? null,
        output_tokens: u.output_tokens ?? null,
      };
      state.results.push({stage: label, usage, prefix_digest: wireTrace.prefix_digest,
        static_cache_fingerprint: wireTrace.static_cache_fingerprint,
        input_items: wireTrace.input_items, transport: wireTrace.transport});
      console.log(JSON.stringify({stage: label, usage,
        same_developer_prefix_as_initial: wireTrace.prefix_digest === state.results[0].prefix_digest,
        input_items: wireTrace.input_items}));
      await writeFile(path, JSON.stringify(state), {mode: 0o600});
    };
    if (stage === "initial") {
      await send("cold_request", "COLD_OK");
      await send("same_gateway_second_turn", "WARM_OK");
    } else if (stage === "reopened") {
      await send("fresh_gateway_after_restart", "REOPEN_OK");
    } else if (stage === "new_chat") {
      await send("new_conversation_default", "OTHER_OK", true);
    } else if (stage === "new_chat_shared") {
      await send("new_conversation_shared_affinity", "SHARED_OK", true);
    } else throw Error("Unknown stage " + stage);
  } finally {
    if (gateway) await gateway.stop();
  }
}

function invoke(stage, path) {
  return new Promise((resolve, reject) => {
    const cp = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", stage, path],
      { stdio: "inherit", env: {...process.env,
        CODEX_GATEWAY_UPSTREAM_TRANSPORT: "http",
        CODEX_GATEWAY_PROMPT_CACHE_TTL: ""} });
    cp.once("error", reject);
    cp.once("exit", (code, signal) => code === 0 ? resolve() :
      reject(new Error("Stage " + stage + " exited " + code + " signal " + signal)));
  });
}

async function main() {
  if (process.argv[2] === "--child") return child(process.argv[3], process.argv[4]);
  const temp = await mkdtemp(join(tmpdir(), "hh-cache-luna-"));
  const path = join(temp, "state.json");
  const state = {conversation: "cache_test_" + randomUUID(),
    other_conversation: "cache_other_" + randomUUID(),
    history: [], results: []};
  try {
    await writeFile(path, JSON.stringify(state), {mode: 0o600});
    await invoke("initial", path);
    // The first gateway process has exited; reopen from serialized history.
    await invoke("reopened", path);
    await invoke("new_chat", path);
    await invoke("new_chat_shared", path);
    const final = JSON.parse(await readFile(path, "utf8"));
    const items = final.results;
    assert.equal(items.length, 5);
    assert.ok(items.slice(0, 3).every(x => x.prefix_digest === items[0].prefix_digest),
      "Developer prefix unexpectedly changed across process restarts");
    console.log("CACHE_LUNA_RESULT " + JSON.stringify({
      model: MODEL, transport: "http_sse",
      ttl: process.env.CACHE_TEST_TTL || "default",
      separate_gateway_processes: 4,
      stable_developer_prefix: true,
      new_conversation_prefix_equal: items[3].prefix_digest === items[0].prefix_digest,
      measurements: items.map(x => ({stage: x.stage, ...x.usage})),
      resumed_cache_hit: (items[2].usage.cached_tokens ?? 0) > 0,
      new_conversation_cache_hit: (items[3].usage.cached_tokens ?? 0) > 0,
      shared_affinity_cache_hit: (items[4].usage.cached_tokens ?? 0) > 0,
    }));
  } finally {
    await rm(temp, {recursive: true, force: true});
  }
}
main().catch(e => {console.error("CACHE_LUNA_FAILURE " + (e?.stack ?? e)); process.exitCode = 1;});
